const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const CLIENT_ID = "123-abc.apps.googleusercontent.com";
const userData = fs.mkdtempSync(path.join(os.tmpdir(), "figurewhispr-google-"));
const storage = path.join(userData, "google-account");
const handlers = new Map();
const broadcasts = [];
let respond = null;
let requests = [];

const stubs = {
  electron: {
    app: { getPath: () => userData },
    net: {
      fetch: async (url, init) => {
        requests.push({ url: String(url), ...init });
        return respond(String(url), init);
      },
    },
    safeStorage: { isEncryptionAvailable: () => false },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
  },
  "./debugLogger": { warn() {}, info() {}, error() {}, debug() {} },
  "./externalUrlOpener": { openExternalUrl: async () => {} },
  "./windowBroadcast": { broadcastToWindows: (_channel, status) => broadcasts.push(status) },
};
const originalLoad = Module._load;
Module._load = function loadWithStubs(request, parent, isMain) {
  return stubs[request] ?? originalLoad.call(this, request, parent, isMain);
};
const googleAccount = require("../../src/helpers/googleAccount");
Module._load = originalLoad;
test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
const invoke = (channel, payload) => handlers.get(`google-account-${channel}`)({}, payload);
const readAccount = () => JSON.parse(fs.readFileSync(path.join(storage, "account.bin"), "utf8"));

let calendarEmails = [];
function reset(account) {
  fs.rmSync(storage, { recursive: true, force: true });
  fs.mkdirSync(storage, { recursive: true });
  fs.writeFileSync(
    path.join(storage, "client.json"),
    JSON.stringify({ clientId: CLIENT_ID, clientSecret: "stored" })
  );
  if (account) signInAs(account);
  requests = [];
  broadcasts.length = 0;
  calendarEmails = [];
  googleAccount.registerGoogleAccountIpc({
    calendar: { getClientId: () => CLIENT_ID, getEmails: () => calendarEmails },
  });
}
function signInAs(account) {
  fs.writeFileSync(
    path.join(storage, "account.bin"),
    JSON.stringify({ email: "me@example.com", expiresAt: Date.now() + 3_600_000, ...account })
  );
}
const revokes = () => requests.filter(({ url }) => url.endsWith("/revoke"));

test("a blank secret keeps the stored one for the same client only", async () => {
  reset();
  await invoke("save-client-config", { clientId: CLIENT_ID, clientSecret: "" });
  assert.equal(googleAccount.getClientConfig().clientSecret, "stored");
  const other = "456-def.apps.googleusercontent.com";
  await invoke("save-client-config", { clientId: other, clientSecret: "" });
  assert.deepEqual(googleAccount.getClientConfig(), {
    clientId: other,
    clientSecret: "",
    source: "settings",
  });
});

test("signing out while a token refreshes doesn't sign back in", async () => {
  reset({ refreshToken: "r1", expiresAt: 0 });
  let answer;
  respond = (url) =>
    url.endsWith("/token") ? new Promise((resolve) => (answer = resolve)) : json({});
  const reading = invoke("read-settings");
  await new Promise(setImmediate);
  await invoke("sign-out");
  answer(json({ access_token: "a2", expires_in: 3600 }));
  assert.equal((await reading).code, "NOT_SIGNED_IN");
  assert.equal(fs.existsSync(path.join(storage, "account.bin")), false);
});

test("a refresh for the last login never lands on the next one", async () => {
  reset({ refreshToken: "r1", expiresAt: 0 });
  let answer;
  respond = () => new Promise((resolve) => (answer = resolve));
  const reading = invoke("read-settings");
  await new Promise(setImmediate);
  signInAs({ refreshToken: "r2", accessToken: "b1", email: "other@example.com" });
  answer(json({ error: "invalid_grant" }, 400));
  assert.equal((await reading).success, false);
  assert.equal(readAccount().refreshToken, "r2");
});

test("Drive refusing a token refreshes it once and repeats the request", async () => {
  reset({ refreshToken: "r1", accessToken: "stale" });
  respond = (url, init) => {
    if (url.endsWith("/token")) return json({ access_token: "fresh", expires_in: 3600 });
    return init.headers.Authorization === "Bearer fresh" ? json({ files: [] }) : json({}, 401);
  };
  assert.deepEqual(await invoke("read-settings"), {
    success: true,
    data: { document: null, revision: null },
  });
  assert.equal(readAccount().accessToken, "fresh");

  respond = (url) =>
    url.endsWith("/token") ? json({ access_token: "again", expires_in: 3600 }) : json({}, 401);
  requests = [];
  assert.equal((await invoke("read-settings")).code, "HTTP_401");
  assert.equal(requests.length, 3, "no endless retry");
});

test("a login Google ended asks for a new sign-in instead of vanishing", async () => {
  reset({ refreshToken: "r1", expiresAt: 0 });
  respond = () => json({ error: "invalid_grant" }, 400);
  assert.equal((await invoke("read-settings")).code, "invalid_grant");
  const { data: status } = await invoke("status");
  assert.deepEqual(
    [status.signedIn, status.needsReconnect, status.email],
    [false, true, "me@example.com"]
  );
  assert.equal(broadcasts.at(-1).needsReconnect, true);
  assert.equal((await invoke("read-settings")).code, "NOT_SIGNED_IN");
});

test("sign-out keeps the grant a connected Google Calendar shares", async () => {
  respond = () => json({});
  reset({ refreshToken: "r1" });
  calendarEmails = ["Me@example.com"];
  await invoke("sign-out");
  assert.equal(revokes().length, 0);
  assert.equal(fs.existsSync(path.join(storage, "account.bin")), false);

  reset({ refreshToken: "r1" });
  calendarEmails = ["other@example.com"];
  await invoke("sign-out");
  assert.equal(revokes().length, 1);
});

test("Reset app data ends the login and leaves nothing to sync with", async () => {
  respond = () => json({});
  reset({ refreshToken: "r1" });
  calendarEmails = ["me@example.com"];
  await googleAccount.eraseStoredAccount();
  assert.equal(revokes().length, 1, "Calendar's grant goes too");
  assert.equal(fs.existsSync(storage), false);
});

test("a save over a copy this device hasn't read is refused", async () => {
  reset({ refreshToken: "r1", accessToken: "a1" });
  const saved = [];
  respond = (url, init) => {
    if (init.method === "PATCH") {
      saved.push(init.body);
      return json({});
    }
    if (url.includes("alt=media")) return json({ version: 1 });
    return json({ files: [{ id: "f1", modifiedTime: "t1", md5Checksum: "m2" }] });
  };
  assert.deepEqual((await invoke("read-settings")).data, {
    document: { version: 1 },
    revision: "m2",
  });
  for (const revision of ["m1", null]) {
    const refused = await invoke("write-settings", { document: { version: 1 }, revision });
    assert.equal(refused.code, "CONFLICT");
  }
  assert.deepEqual(saved, []);
  const written = await invoke("write-settings", { document: { version: 1 }, revision: "m2" });
  assert.equal(written.success, true);
  assert.equal(saved.length, 1);
});
