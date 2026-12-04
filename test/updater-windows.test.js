const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Windows updates (updater.js, electron-updater path): a background check that
// finds a release raises a notification, a manual "Check for updates…" opens
// the download dialog. electron-updater emits 'update-available' and only then
// resolves checkForUpdates(); the handler awaits the release notes first, so
// it has to capture the manual flag before that await — reading it afterwards
// saw it already cleared and a manual check fell through to the notification.
//
// node --test runs each file in its own process, so faking process.platform
// here does not leak into other test files.

Object.defineProperty(process, "platform", { value: "win32" });

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "prts-updater-"));
const calls = [];
class FakeNotification extends EventEmitter {
  constructor(options) { super(); this.options = options; }
  static isSupported() { return true; }
  show() { calls.push({ kind: "notification", title: this.options.title }); }
}
const autoUpdater = new EventEmitter();
autoUpdater.checkForUpdates = async function () {
  await new Promise((resolve) => setTimeout(resolve, 5)); // the network round trip
  this.emit("update-available", { version: "9.9.9" });
  return { isUpdateAvailable: true }; // resolves right after the event, like doCheckForUpdates
};
const electronMock = {
  app: { isPackaged: true, getVersion: () => "0.7.6", getPath: () => tmp },
  ipcMain: { handle() {} },
  shell: { openExternal() {} },
  nativeTheme: {},
  BrowserWindow: class {},
  Notification: FakeNotification,
  dialog: {
    showMessageBox: async (options) => {
      calls.push({ kind: "dialog", message: options.message });
      return { response: 0 }; // "稍后" (later)
    }
  },
  net: {
    fetch: async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { ok: true, json: async () => [{ tag_name: "v9.9.9", body: "notes" }] };
    }
  }
};
const originalLoad = Module._load;
Module._load = function (request) {
  if (request === "electron") return electronMock;
  if (request === "electron-updater") return { autoUpdater };
  return originalLoad.apply(this, arguments);
};

// init() schedules periodic re-checks; unref them so the file can finish.
const realSetInterval = global.setInterval;
global.setInterval = (...args) => {
  const timer = realSetInterval(...args);
  timer.unref?.();
  return timer;
};

test.after(() => {
  global.setInterval = realSetInterval;
  Module._load = originalLoad;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("Windows: a background check notifies, a manual check opens the download dialog", async () => {
  const updater = require("../src/main/updater");
  updater.init();
  await wait(150);
  assert.deepEqual(calls.map((call) => call.kind), ["notification"], JSON.stringify(calls));

  calls.length = 0;
  updater.checkNow();
  await wait(150);
  assert.deepEqual(calls.map((call) => call.kind), ["dialog"], JSON.stringify(calls));
  assert.match(calls[0].message, /9\.9\.9/);

  // The manual flag is consumed: the next background find notifies again.
  calls.length = 0;
  await autoUpdater.checkForUpdates();
  await wait(100);
  assert.deepEqual(calls.map((call) => call.kind), ["notification"], JSON.stringify(calls));
});
