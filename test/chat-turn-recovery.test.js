const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// End-to-end turn recovery in the popover chat (chat.js), with both CLIs
// faked the same way as chat-backend-fallbacks.test.js (every spawn captured,
// every synchronous probe scripted):
//   - Codex `exec --json` sends each agent message as its own item; a second
//     message must be appended, not dropped as a "reconciled" duplicate;
//   - a resumed Codex session the CLI no longer has ("No saved session found")
//     is dropped and the turn replayed once on a fresh session, quietly;
//   - an unavailable Claude --model on a silent self-turn is retried silently:
//     the error text never becomes her reply and the retry stays silent;
//   - Stop on a running turn ends it without an "exited with code" notice;
//   - Stop while a turn is still launching (before the CLI spawns) cancels it
//     instead of letting the CLI start anyway;
//   - a proactive check with an unreadable editor snapshot is skipped without
//     leaving the silent-turn state behind for the Doctor's next message.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prts-turn-recovery-"));
const binDir = path.join(tmp, "bin");
const home = path.join(tmp, "home");
const codexHome = path.join(tmp, "codex-home");
for (const dir of [binDir, home, codexHome]) fs.mkdirSync(dir);
for (const name of ["claude", "codex"]) {
  fs.writeFileSync(path.join(binDir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}
process.env.PATH = binDir;
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.CODEX_HOME = codexHome;

const electronMock = {
  app: { getPath: () => tmp },
  shell: { openExternal: async () => {}, openPath: async () => {} },
  Notification: class { show() {} },
  net: { fetch: async () => { throw new Error("network is not used in this test"); } },
  desktopCapturer: { getSources: async () => [] },
  screen: { getPrimaryDisplay: () => ({ size: { width: 1, height: 1 }, scaleFactor: 1 }) }
};
const originalLoad = Module._load;
Module._load = function (request) {
  if (request === "electron") return electronMock;
  return originalLoad.apply(this, arguments);
};

function installModuleStub(modulePath, exports) {
  const resolved = require.resolve(modulePath);
  const stub = new Module(resolved);
  stub.filename = resolved;
  stub.loaded = true;
  stub.exports = exports;
  require.cache[resolved] = stub;
}

const procs = [];

function cliName(command) {
  return path.basename(String(command)).replace(/\.(cmd|exe|bat)$/i, "");
}

function spawnCliSync(command, args) {
  const name = cliName(command);
  if (args[0] === "--version") {
    return { status: 0, stdout: name === "codex" ? "codex-cli 0.50.0" : "2.1.0", stderr: "" };
  }
  if (args[0] === "--help" && name === "claude") {
    return { status: 0, stdout: "Options:\n  --model <model>    Model for the current session", stderr: "" };
  }
  return { status: 1, stdout: "", stderr: "" };
}

function spawnCli(command, args) {
  const proc = new EventEmitter();
  proc.command = command;
  proc.name = cliName(command);
  proc.args = args;
  proc.pid = 2000 + procs.length;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = { on() {}, write() {}, end() {} };
  proc.killed = false;
  proc.kill = () => { proc.killed = true; };
  procs.push(proc);
  return proc;
}

installModuleStub("../src/main/cli-spawn", {
  spawnCli,
  spawnCliSync,
  killProcessTree(proc) { if (proc) proc.killed = true; }
});
installModuleStub("../src/main/priestess-provider", {
  startTurn: () => { throw new Error("the built-in backend is not used in this test"); },
  chatCompletionsUrl: () => null,
  testConnection: async () => ({ ok: false })
});

const settings = require("../src/main/settings");
const chat = require("../src/main/chat");

const events = [];
chat.subscribe((event) => events.push(event));

test.after(() => {
  Module._load = originalLoad;
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function settle() {
  for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

const turnProcs = () => procs.filter((proc) => proc.args[0] !== "debug");
const lastTurn = () => turnProcs()[turnProcs().length - 1];

function emitLines(proc, lines) {
  for (const line of lines) proc.stdout.emit("data", Buffer.from(`${JSON.stringify(line)}\n`));
}

async function sendAndStart(text) {
  const before = turnProcs().length;
  const result = chat.send(text);
  assert.equal(result.ok, true, `send should be accepted: ${JSON.stringify(result)}`);
  await settle();
  assert.equal(turnProcs().length, before + 1, "the turn should have spawned its CLI");
  return lastTurn();
}

const history = () => chat.getHistory();
const lastAssistant = () => history().filter((entry) => entry.role === "assistant").pop();
const systemTexts = () => history().filter((entry) => entry.role === "system").map((entry) => entry.text);
const idleEvents = () => events.filter((event) => event.kind === "status" && event.status === "idle");

test("Codex: a second agent message in the same turn is appended, not dropped", async () => {
  settings.set({ chatProvider: "codex", vibeCodingMode: "companion", codexModel: "", codexReasoningEffort: "" });
  const turn = await sendAndStart("两段回复");
  emitLines(turn, [
    { type: "thread.started", thread_id: "thread-one" },
    { type: "turn.started" },
    { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "我先看看目录。" } },
    { type: "item.started", item: { id: "item_1", type: "command_execution", command: "ls" } },
    { type: "item.completed", item: { id: "item_1", type: "command_execution", command: "ls", exit_code: 0 } },
    { type: "item.completed", item: { id: "item_2", type: "agent_message", text: "看完了，一切正常。" } },
    { type: "turn.completed", usage: {} }
  ]);
  turn.emit("close", 0);
  await settle();
  const reply = lastAssistant().text;
  assert.match(reply, /我先看看目录。/);
  assert.match(reply, /看完了，一切正常。/, `the second message was dropped: ${JSON.stringify(reply)}`);
  assert.equal(chat.isBusy(), false);
});

test("Codex: a session the CLI no longer has is dropped and the turn replayed once on a fresh one", async () => {
  // The previous test's turn left thread-one as the Codex session.
  const systemBefore = systemTexts().length;
  const first = await sendAndStart("继续");
  assert.ok(first.args.includes("resume"), `the turn resumes the saved session: ${first.args.join(" ")}`);
  assert.ok(first.args.includes("thread-one"));
  emitLines(first, [{ type: "error", message: "No saved session found with ID thread-one" }]);
  first.stderr.emit("data", Buffer.from("Error: No saved session found with ID thread-one\n"));
  first.emit("close", 1);
  await settle();

  const retry = lastTurn();
  assert.notEqual(retry, first, "the turn is replayed");
  assert.equal(retry.args.includes("resume"), false, `the replay starts a fresh session: ${retry.args.join(" ")}`);
  emitLines(retry, [
    { type: "thread.started", thread_id: "thread-two" },
    { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "接着说。" } },
    { type: "turn.completed", usage: {} }
  ]);
  retry.emit("close", 0);
  await settle();
  assert.equal(lastAssistant().text, "接着说。");
  assert.deepEqual(systemTexts().slice(systemBefore), [], "the self-heal is quiet: no error notice");
  assert.equal(chat.getSessionIds().codex, "thread-two");
  assert.equal(chat.isBusy(), false);
});

test("Claude: an unavailable --model on a silent self-turn is retried silently, never shown as her reply", async () => {
  settings.set({ chatProvider: "claude", claudeModel: "claude-retired-model", claudeReasoningEffort: "" });
  chat.refreshProviderAvailability();
  const assistantBefore = history().filter((entry) => entry.role === "assistant").length;
  const idleBefore = idleEvents().length;

  const result = chat.sendProactive();
  assert.equal(result.ok, true, JSON.stringify(result));
  await settle();
  const first = lastTurn();
  assert.equal(first.name, "claude");
  const modelAt = first.args.indexOf("--model");
  assert.deepEqual(first.args.slice(modelAt, modelAt + 2), ["--model", "claude-retired-model"]);
  assert.equal(first.args.includes("--dangerously-skip-permissions"), false);
  emitLines(first, [
    { type: "system", subtype: "init", session_id: "11111111-1111-4111-8111-111111111111" },
    { type: "assistant", error: "model_not_found", message: { model: "<synthetic>", content: [{ type: "text", text: "There's an issue with the selected model (claude-retired-model)." }] } },
    { type: "result", subtype: "success", is_error: true, result: "There's an issue with the selected model (claude-retired-model).", session_id: "11111111-1111-4111-8111-111111111111" }
  ]);
  first.emit("close", 1);
  await settle();

  const retry = lastTurn();
  assert.notEqual(retry, first, "the turn is replayed with the default model");
  assert.equal(retry.args.includes("--model"), false, retry.args.join(" "));
  assert.equal(retry.args.includes("--dangerously-skip-permissions"), false, "the replay keeps the silent turn's tool limits");
  assert.equal(settings.get("claudeModel"), "");
  emitLines(retry, [
    { type: "result", subtype: "success", is_error: false, result: "[[silent]]", session_id: "22222222-2222-4222-8222-222222222222" }
  ]);
  retry.emit("close", 0);
  await settle();

  const replies = history().filter((entry) => entry.role === "assistant");
  assert.equal(replies.length, assistantBefore, "neither the error text nor [[silent]] joins history");
  assert.equal(replies.some((entry) => /issue with the selected model/.test(entry.text || "")), false);
  const idles = idleEvents().slice(idleBefore);
  assert.ok(idles.length >= 1);
  assert.equal(idles[idles.length - 1].silent, true, "the replayed turn still ends as a silent one");
  assert.equal(chat.isBusy(), false);
});

test("Stop on a running turn ends it quietly: no \"exited with code\" notice", async () => {
  settings.set({ chatProvider: "claude", claudeModel: "" });
  const systemBefore = systemTexts().length;
  const idleBefore = idleEvents().length;
  const turn = await sendAndStart("说一段很长的话");
  emitLines(turn, [{ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "好的，我" } } }]);
  chat.cancel();
  assert.equal(turn.killed, true);
  // A killed tree exits non-zero rather than by signal on Windows (taskkill
  // /F leaves exit code 1), and a CLI that traps SIGTERM exits 143.
  turn.emit("close", 1);
  await settle();
  assert.deepEqual(
    systemTexts().slice(systemBefore).filter((text) => /exited with code|退出码|报错/.test(text)),
    [],
    "a cancelled turn is not reported as a failure"
  );
  const idles = idleEvents().slice(idleBefore);
  assert.equal(idles.length, 1, "one idle for the cancelled turn");
  assert.equal(idles[0].cancelled, true);
  assert.equal(chat.isBusy(), false);
});

test("Stop while a turn is still launching cancels it before the CLI spawns", async () => {
  // send() only schedules the launch (setImmediate); Stop lands before it.
  settings.set({ chatProvider: "claude", claudeModel: "" });
  const turnsBefore = turnProcs().length;
  const idleBefore = idleEvents().length;
  const result = chat.send("算了不用了");
  assert.equal(result.ok, true);
  chat.cancel();
  await settle();
  assert.equal(turnProcs().length, turnsBefore, "the CLI never starts");
  const idles = idleEvents().slice(idleBefore);
  assert.equal(idles.length, 1, `exactly one idle: ${JSON.stringify(idles)}`);
  assert.equal(idles[0].cancelled, true);
  assert.equal(chat.isBusy(), false);

  // The next message runs normally (the cancel request did not leak into it).
  const next = await sendAndStart("下一条");
  emitLines(next, [{ type: "result", subtype: "success", is_error: false, result: "在的。", session_id: "33333333-3333-4333-8333-333333333333" }]);
  next.emit("close", 0);
  await settle();
  assert.equal(lastAssistant().text, "在的。");
});

test("a proactive check with an unreadable editor snapshot is skipped and leaves no silent state", async () => {
  const turnsBefore = turnProcs().length;
  // Odd but readable field types are tolerated by the prompt builder: a
  // numeric file name, a details field that is not a list.
  let index = 0;
  for (const diag of [
    { errors: 2, warnings: 0, totalFilesWithProblems: 1, details: [{ file: 42, severity: "error", line: 1, message: "x" }] },
    { errors: 1, details: "not-a-list" }
  ]) {
    const result = chat.sendProactive({ diagnosticContext: diag });
    assert.equal(result.ok, true, JSON.stringify(result));
    await settle();
    const turn = lastTurn();
    assert.equal(turnProcs().length, turnsBefore + index + 1);
    index += 1;
    emitLines(turn, [{ type: "result", subtype: "success", is_error: false, result: "[[silent]]", session_id: "44444444-4444-4444-8444-44444444444" + index }]);
    turn.emit("close", 0);
    await settle();
    assert.equal(chat.isBusy(), false);
  }
  // A snapshot the builder cannot read at all reaches the guard in
  // sendProactive: the check is skipped, nothing spawns.
  const hostile = { errors: 1, warnings: 0, totalFilesWithProblems: 1 };
  Object.defineProperty(hostile, "details", { get() { throw new Error("unreadable"); } });
  const skipped = chat.sendProactive({ diagnosticContext: hostile });
  assert.deepEqual(skipped, { ok: false, reason: "bad-context" });
  await settle();
  assert.equal(turnProcs().length, turnsBefore + 2);

  // The Doctor's next message is a normal, visible turn.
  const assistantBefore = history().filter((entry) => entry.role === "assistant").length;
  const turn = await sendAndStart("你好");
  emitLines(turn, [{ type: "result", subtype: "success", is_error: false, result: "博士好。", session_id: "66666666-6666-4666-8666-666666666666" }]);
  turn.emit("close", 0);
  await settle();
  const replies = history().filter((entry) => entry.role === "assistant");
  assert.equal(replies.length, assistantBefore + 1);
  assert.equal(replies[replies.length - 1].text, "博士好。");
});

test("a message sent while a replay is pending queues behind it instead of taking its slot", async () => {
  settings.set({ chatProvider: "codex", codexModel: "", codexReasoningEffort: "" });
  let turn = await sendAndStart("建个会话");
  emitLines(turn, [
    { type: "thread.started", thread_id: "thread-gap" },
    { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "好。" } },
    { type: "turn.completed", usage: {} }
  ]);
  turn.emit("close", 0);
  await settle();

  const first = await sendAndStart("继续");
  assert.ok(first.args.includes("thread-gap"));
  const turnsBefore = turnProcs().length;
  emitLines(first, [{ type: "error", message: "No saved session found with ID thread-gap" }]);
  first.emit("close", 1);
  // Same tick as the close: the replay has not launched yet.
  const sent = chat.send("插队");
  assert.equal(sent.queued, true, `the gap is occupied: ${JSON.stringify(sent)}`);
  await settle();
  assert.equal(turnProcs().length, turnsBefore + 1, "only the replay starts");
  const retry = lastTurn();
  assert.equal(retry.args.includes("resume"), false);
  emitLines(retry, [
    { type: "thread.started", thread_id: "thread-gap-2" },
    { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "接着说。" } },
    { type: "turn.completed", usage: {} }
  ]);
  retry.emit("close", 0);
  await settle();
  assert.equal(turnProcs().length, turnsBefore + 2, "then the queued message");
  turn = lastTurn();
  emitLines(turn, [
    { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "插队收到。" } },
    { type: "turn.completed", usage: {} }
  ]);
  turn.emit("close", 0);
  await settle();
  const replies = history().filter((entry) => entry.role === "assistant").map((entry) => entry.text);
  assert.deepEqual(replies.slice(-2), ["接着说。", "插队收到。"]);
  assert.equal(chat.isBusy(), false);
});

test("Stop while a replay is pending cancels it", async () => {
  const first = await sendAndStart("再来一次");
  assert.ok(first.args.includes("thread-gap-2"), first.args.join(" "));
  const turnsBefore = turnProcs().length;
  const idleBefore = idleEvents().length;
  emitLines(first, [{ type: "error", message: "No saved session found with ID thread-gap-2" }]);
  first.emit("close", 1);
  chat.cancel();
  await settle();
  assert.equal(turnProcs().length, turnsBefore, "the replay never starts");
  const idles = idleEvents().slice(idleBefore);
  assert.equal(idles.length, 1, JSON.stringify(idles));
  assert.equal(idles[0].cancelled, true);
  assert.equal(chat.isBusy(), false);

  // The next turn is a normal one with fresh self-heal attempts.
  const next = await sendAndStart("好了");
  emitLines(next, [
    { type: "item.completed", item: { id: "item_0", type: "agent_message", text: "嗯。" } },
    { type: "turn.completed", usage: {} }
  ]);
  next.emit("close", 0);
  await settle();
  assert.equal(lastAssistant().text, "嗯。");
});
