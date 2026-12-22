const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "electron") return { app: {}, BrowserWindow: { getAllWindows: () => [] } };
  if (request === "./debugLogger") return { debug() {}, info() {}, warn() {}, error() {} };
  return originalLoad.call(this, request, parent, isMain);
};
const CliBridge = require("../../src/helpers/cliBridge");
Module._load = originalLoad;

test("quitting leaves the bridge file a running OpenWhispr wrote", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-bridge-file-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bridge = new CliBridge({});
  bridge.bridgeFilePath = path.join(dir, "cli-bridge.json");

  fs.writeFileSync(bridge.bridgeFilePath, JSON.stringify({ port: 8201, token: "theirs" }));
  bridge._removeBridgeFile("ours");
  assert.equal(fs.existsSync(bridge.bridgeFilePath), true);

  fs.writeFileSync(bridge.bridgeFilePath, JSON.stringify({ port: 8200, token: "ours" }));
  bridge._removeBridgeFile("ours");
  assert.equal(fs.existsSync(bridge.bridgeFilePath), false);
  bridge._removeBridgeFile("ours");
});
