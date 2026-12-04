const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// The typewriter (renderer.js appendChunk / tickTyping) reveals a streamed
// reply a few characters per frame. A history re-render that lands after the
// turn ended but before the buffer drained (the Doctor sends a follow-up while
// she is still "typing", main pushes his message first) used to render the
// full reply as markdown and then keep typing the buffered tail after it.
// buildMsgEl / renderHistory / the typewriter are lifted from both renderer
// copies and driven against a tiny fake DOM with a manual frame clock.

const ROOT = path.resolve(__dirname, "..");
const COPIES = {
  tray: path.join(ROOT, "src/renderer/renderer.js"),
  vscode: path.join(ROOT, "vscode-extension/media/renderer.js")
};

function lift(source, header) {
  const start = source.indexOf(header);
  assert.notEqual(start, -1, `missing: ${header}`);
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}" && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error(`unbalanced: ${header}`);
}

class FakeNode {
  constructor(type) { this.nodeType = type; this.parent = null; }
  remove() {
    if (!this.parent) return;
    this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
}
class FakeText extends FakeNode {
  constructor(data) { super(3); this.data = data; }
  appendData(data) { this.data += data; }
  get text() { return this.data; }
}
class FakeEl extends FakeNode {
  constructor(tag) {
    super(1);
    this.tag = tag;
    this.children = [];
    this.dataset = {};
    this.classes = new Set();
    this.html = null;
    this.classList = {
      add: (c) => this.classes.add(c),
      remove: (c) => this.classes.delete(c),
      contains: (c) => this.classes.has(c),
      toggle() {}
    };
  }
  set className(value) { this.classes = new Set(String(value).split(/\s+/).filter(Boolean)); }
  get className() { return [...this.classes].join(" "); }
  append(...nodes) {
    for (const n of nodes) {
      const node = typeof n === "string" ? new FakeText(n) : n;
      node.parent = this;
      this.children.push(node);
    }
  }
  appendChild(node) { this.append(node); return node; }
  replaceChildren() { this.children = []; this.html = null; }
  set textContent(value) { this.children = []; this.html = null; this.append(new FakeText(String(value))); }
  get textContent() {
    return (this.html || "") + this.children.map((c) => (c.nodeType === 3 ? c.data : c.textContent)).join("");
  }
  set innerHTML(value) { this.children = []; this.html = String(value); }
  get lastChild() { return this.children[this.children.length - 1] || null; }
  get text() {
    if (this.classes.has("cursor")) return "▍";
    if (this.classes.has("msg-time")) return "";
    return (this.html || "") + this.children.map((c) => c.text).join("");
  }
  querySelector(selector) {
    const byId = /data-id="([^"]+)"/.exec(selector);
    const byClass = /^\.([\w-]+)$/.exec(selector);
    const walk = (node) => {
      for (const child of node.children || []) {
        if (child.nodeType === 1 && ((byId && child.dataset.id === byId[1]) || (byClass && child.classes.has(byClass[1])))) {
          return child;
        }
        const found = walk(child);
        if (found) return found;
      }
      return null;
    };
    return walk(this);
  }
  querySelectorAll() { return []; }
}

function loadTypewriter(file) {
  const source = fs.readFileSync(file, "utf8");
  let frames = [];
  const context = {
    console, Map, Set, Number, String, Boolean, Array, Math, Date,
    Node: { TEXT_NODE: 3 },
    __now: 0,
    document: { createElement: (tag) => new FakeEl(tag), createTextNode: (data) => new FakeText(data) },
    chatStream: Object.assign(new FakeEl("main"), { scrollHeight: 0, scrollTop: 0, clientHeight: 0 }),
    window: { chatApi: {} },
    requestAnimationFrame: (fn) => { frames.push(fn); return frames.length; },
    cancelAnimationFrame() {}
  };
  context.performance = { now: () => context.__now };
  const code = [
    "let chatRunning = false; let currentAssistantId = null; let lastHistory = []; let queueLength = 0;",
    "const toolExpanded = new Set(); const mdCache = new Map(); let pendingFinalRender = false;",
    "const TYPING_CHARS_PER_SEC = 90; const typingState = new Map();",
    "function t(key) { return key; }",
    "function appendBubbleTime(el, msg) { if (!msg.ts) return; const s = document.createElement('span'); s.className = 'msg-time'; el.append(s); }",
    "function renderMarkdownCached(m) { return m.text ? '<p>' + m.text + '</p>' : ''; }",
    "function applyTargetsFor() { return new Map(); }",
    "function checkAndUpdateHtmlPreview() {}",
    "function renderThinkingBubble(el) { el.classList.add('thinking'); }",
    lift(source, "function buildMsgEl("),
    lift(source, "function renderHistory("),
    lift(source, "function ensureCursor("),
    lift(source, "function removeCursor("),
    lift(source, "function appendChunk("),
    lift(source, "function tickTyping("),
    "globalThis.__api = { renderHistory, appendChunk, setRunningFlag(v) { chatRunning = v; }, typingCount: () => typingState.size };"
  ].join("\n");
  vm.runInNewContext(code, context);
  const runFrames = (count, dtMs = 16) => {
    for (let k = 0; k < count; k += 1) {
      context.__now += dtMs;
      const queue = frames;
      frames = [];
      queue.forEach((fn) => fn());
    }
  };
  return { api: context.__api, runFrames, stream: context.chatStream };
}

for (const [name, file] of Object.entries(COPIES)) {
  test(`${name}: a re-render after the turn ended does not type the reply's tail twice`, () => {
    const { api, runFrames, stream } = loadTypewriter(file);
    const reply = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".repeat(4);
    const u1 = { id: "u1", role: "user", text: "hi", ts: 1 };
    api.setRunningFlag(true);
    api.renderHistory([u1, { id: "a1", role: "assistant", text: "", ts: 2 }]);
    api.appendChunk("a1", reply); // the whole reply arrives in one burst
    runFrames(30); // ~0.5 s of typing at 90 chars/s: most of it still buffered
    api.renderHistory([u1, { id: "a1", role: "assistant", text: reply, ts: 2 }]);
    api.setRunningFlag(false); // status idle while the typewriter is still draining
    api.renderHistory([u1, { id: "a1", role: "assistant", text: reply, ts: 2 }, { id: "u2", role: "user", text: "thanks", ts: 3 }]);

    // Mid-drain the bubble still shows plain revealed text with the cursor.
    const typingBubble = stream.querySelector('.msg.assistant[data-id="a1"]');
    assert.ok(reply.startsWith(typingBubble.text.replace("▍", "")), JSON.stringify(typingBubble.text));
    assert.ok(typingBubble.text.endsWith("▍"));

    runFrames(200);
    assert.equal(api.typingCount(), 0, "the typewriter finished");
    const bubble = stream.querySelector('.msg.assistant[data-id="a1"]');
    assert.equal(bubble.text, `<p>${reply}</p>`, "the drained reply is promoted to markdown, once");
  });
}

for (const [name, file] of Object.entries(COPIES)) {
  test(`${name}: a view that never saw the turn start keeps the text it typed`, () => {
    // A VS Code panel whose "running" status was lost: chunks stream while
    // chatRunning is false and lastHistory still holds the empty placeholder.
    const { api, runFrames, stream } = loadTypewriter(file);
    const u1 = { id: "u1", role: "user", text: "hi", ts: 1 };
    api.renderHistory([u1, { id: "a1", role: "assistant", text: "", ts: 2 }]);
    api.appendChunk("a1", "Hel");
    runFrames(20);
    assert.equal(api.typingCount(), 0, "drained");
    assert.equal(stream.querySelector('.msg.assistant[data-id="a1"]').text, "Hel", "a stale snapshot does not wipe it");
    api.appendChunk("a1", "lo");
    runFrames(20);
    assert.equal(stream.querySelector('.msg.assistant[data-id="a1"]').text, "Hello");

    // The finished reply's history renders it as markdown, once.
    api.renderHistory([u1, { id: "a1", role: "assistant", text: "Hello", ts: 2 }]);
    assert.equal(stream.querySelector('.msg.assistant[data-id="a1"]').text, "<p>Hello</p>");
  });
}
