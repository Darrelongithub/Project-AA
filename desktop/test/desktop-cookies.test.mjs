import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test, { beforeEach } from "node:test";

const require = createRequire(import.meta.url);
const Module = require("node:module");
let order = [];
let blankError = null;

class FakeBrowserWindow {
  constructor() {
    let attached = false;
    let destroyed = false;
    this.webContents = {
      debugger: {
        attach(version) { order.push(`attach:${version}`); attached = true; },
        detach() { order.push("detach"); attached = false; },
        isAttached() { return attached; },
        on() {},
        async sendCommand(method) { order.push(`send:${method}`); return {}; },
      },
      setWindowOpenHandler() {},
      on() {},
      isDestroyed() { return destroyed; },
      markDestroyed() { destroyed = true; },
      stop() { order.push("stop"); },
    };
  }

  async loadURL(url) {
    order.push(`load:${url}`);
    if (blankError) throw blankError;
  }

  isDestroyed() { return this.webContents.isDestroyed(); }
  destroy() { order.push("destroy"); this.webContents.markDestroyed(); }
}

// The real module reads BrowserWindow from the mocked Electron export when a
// transport is constructed. No Electron binary or display is needed for this
// ordering regression test; Windows remains the runtime proof gate.
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "electron") {
    return { BrowserWindow: FakeBrowserWindow, session: {} };
  }
  return originalLoad.call(this, request, parent, isMain);
};
let DesktopCookieTransport;
try {
  ({ DesktopCookieTransport } = require("../dist/desktop-cookies.js"));
} finally {
  Module._load = originalLoad;
}

beforeEach(() => {
  order = [];
  blankError = null;
});

test("cookie transport commits a blank document before attaching CDP", async () => {
  const transport = await DesktopCookieTransport.open("https://localhost:8443", "persist:ars-desktop");
  assert.deepEqual(order, [
    "load:about:blank",
    "attach:1.3",
    "send:Network.enable",
    "send:Page.enable",
  ]);
  transport.close();
  assert.deepEqual(order.slice(-2), ["detach", "destroy"]);
});

test("cookie transport closes the hidden window when blank priming fails", async () => {
  blankError = new Error("synthetic blank-load failure");
  await assert.rejects(
    DesktopCookieTransport.open("https://localhost:8443", "persist:ars-desktop"),
    /synthetic blank-load failure/,
  );
  assert.deepEqual(order, ["load:about:blank", "destroy"]);
});
