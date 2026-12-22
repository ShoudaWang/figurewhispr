// Settings sync between two computers on one Google account. Each Device keeps
// its own localStorage and what main stores (.env values, SQLite lists, API
// keys); start() boots the real settings store and sync service over them, the
// way a launch does, and Drive is one shared document.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness.js");

const SYNC = "/services/googleSettingsSync.ts";
const STORE = "/stores/settingsStore.ts";

function createWorld(vite, window) {
  const drive = { text: null, revision: 0, writes: 0, beforeWrite: null };
  const readDrive = () => (drive.text ? JSON.parse(drive.text) : null);

  class Device {
    constructor(id, main = {}) {
      this.id = id;
      this.storage = new Map([["onboardingCompleted", "true"]]);
      this.main = { activationMode: "tap", dictionary: [], snippets: [], apiKeys: {}, ...main };
      this.email = "me@example.com";
      this.relaunches = 0;
      this.activity = { busy: false, focused: false };
    }

    async start() {
      const { storage, main } = this;
      const localStorage = {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, String(value)),
        removeItem: (key) => storage.delete(key),
        clear: () => storage.clear(),
      };
      globalThis.localStorage = localStorage;
      window.localStorage = localStorage;
      const ok = (data) => ({ success: true, data });
      window.electronAPI = {
        getGeminiKey: async () => main.apiKeys.gemini ?? "",
        saveGeminiKey: async (value) => void (main.apiKeys.gemini = value),
        getVoiceAgentKey: async () => main.voiceAgentKey ?? "",
        getActivationMode: async () => main.activationMode,
        getDictionary: async () => main.dictionary,
        setDictionary: async (words) => void (main.dictionary = words),
        getSnippets: async () => main.snippets,
        setSnippets: async (snippets) => void (main.snippets = snippets),
        acalGetConnectionStatus: async () => ({ connected: Boolean(main.appleCalendar) }),
        relaunchApp: async () => void this.relaunches++,
        googleAccount: {
          getStatus: async () => ok({ signedIn: true, email: this.email }),
          getDeviceId: async () => ok(this.id),
          readSettings: async () =>
            ok({ document: readDrive(), revision: drive.text ? String(drive.revision) : null }),
          writeSettings: async ({ document, revision }) => {
            const interrupt = drive.beforeWrite;
            drive.beforeWrite = null;
            interrupt?.();
            if (revision !== (drive.text ? String(drive.revision) : null)) {
              return { success: false, code: "CONFLICT", error: "conflict" };
            }
            drive.text = JSON.stringify(document);
            drive.revision++;
            drive.writes++;
            return ok({ success: true });
          },
          getActivity: async () => this.activity,
          saveStartupSettings: async (settings) => {
            for (const key of ["activationMode", "voiceAgentKey"]) {
              if (key in settings && !main.refuses?.includes(key)) main[key] = settings[key];
            }
            return { success: true };
          },
          onStatusChanged: () => () => {},
        },
      };
      // A new launch: the store and everything importing it load again.
      const loaded = await vite.moduleGraph.getModuleByUrl(STORE, true);
      if (loaded) vite.moduleGraph.invalidateModule(loaded);
      const store = await vite.ssrLoadModule(STORE);
      this.sync = await vite.ssrLoadModule(SYNC);
      this.store = () => store.useSettingsStore.getState();
      await store.initializeSettings();
      return this;
    }

    get(key) {
      return this.storage.get(key) ?? null;
    }

    /** Launch and sync until the app has no reason to restart again. */
    async session() {
      await this.start();
      const outcomes = [];
      for (let pass = 0; pass < 5; pass++) {
        const before = this.relaunches;
        outcomes.push(await this.sync.syncNow({ automatic: true }));
        if (this.relaunches === before) return outcomes;
        await this.start();
      }
      return outcomes;
    }
  }

  return { drive, readDrive, Device };
}

// The agent's name joins every dictionary at launch.
const words = (device) => device.main.dictionary.filter((word) => word !== "OpenWhispr").sort();

test("Google settings sync", async (parent) => {
  const { window } = installBrowserGlobals(parent, {});
  const vite = await createRendererServer(parent, { cachePrefix: "google-sync-" });
  const setup = () => createWorld(vite, window);

  await parent.test("two computers settle instead of restarting each other", async (t) => {
    const { drive, Device } = setup();
    const a = new Device("a", {
      activationMode: "push",
      appleCalendar: true,
      snippets: [{ id: 1, trigger: "sig", replacement: "Regards" }],
    });
    const b = new Device("b", {
      snippets: [{ id: 9, trigger: "addr", replacement: "1 Main St" }],
    });
    await a.session();
    await b.session();
    await a.session();
    const settled = [a.relaunches, b.relaunches, drive.writes];
    for (let round = 0; round < 2; round++) {
      assert.deepEqual(await a.session(), ["unchanged"]);
      assert.deepEqual(await b.session(), ["unchanged"]);
    }
    assert.deepEqual([a.relaunches, b.relaunches, drive.writes], settled);
    assert.equal(b.main.activationMode, "push", "main's own copy is set, not just localStorage");
    for (const device of [a, b]) {
      assert.deepEqual(device.main.snippets.map(({ trigger }) => trigger).sort(), ["addr", "sig"]);
    }
    assert.equal(a.get("appleCalendarConnected"), "true");
    assert.notEqual(b.get("appleCalendarConnected"), "true", "calendars belong to one computer");
  });

  await parent.test("edits made on both computers between syncs all survive", async (t) => {
    const { Device } = setup();
    const a = new Device("a", { dictionary: ["Shared", "Old"] });
    const b = new Device("b");
    await a.session();
    await b.session();
    assert.deepEqual(words(b), ["Old", "Shared"]);

    await a.start();
    a.store().setCustomDictionary(["Shared", "Old", "FromA"]);
    a.store().setOnboardingUseCaseNote("model-a");
    assert.equal(await a.sync.syncNow(), "uploaded");

    await b.start();
    b.store().setCustomDictionary(["Shared", "FromB"]);
    b.store().setCustomPrompt("cleanup", "Prompt B");
    assert.deepEqual([await b.sync.syncNow(), b.relaunches > 0], ["applied", true]);
    await b.session();
    await a.session();
    for (const device of [a, b]) {
      assert.deepEqual(words(device), ["FromA", "FromB", "Shared"], device.id);
      assert.equal(device.get("onboardingUseCaseNote"), "model-a", device.id);
      assert.equal(device.get("customPrompt.cleanup"), "Prompt B", device.id);
    }
  });

  await parent.test("a word from another computer arrives without a restart", async (t) => {
    const { Device } = setup();
    const a = new Device("a");
    const b = new Device("b");
    await a.session();
    await b.session();
    await a.start();
    a.store().setCustomDictionary(["Fresh"]);
    await a.sync.syncNow();
    await b.start();
    const before = b.relaunches;
    assert.equal(await b.sync.syncNow({ automatic: true }), "applied");
    assert.equal(b.relaunches, before);
    assert.deepEqual(b.store().customDictionary, ["Fresh"]);
    assert.deepEqual(words(b), ["Fresh"]);
  });

  await parent.test(
    "a setting this computer can't keep is tried once, not on every sync",
    async (t) => {
      const { drive, readDrive, Device } = setup();
      const a = new Device("a", { voiceAgentKey: "F9" });
      a.storage.set("voiceAgentKey", "F9");
      const b = new Device("b", { voiceAgentKey: "F7", refuses: ["voiceAgentKey"] });
      b.storage.set("voiceAgentKey", "F7");
      await a.session();
      await b.session();
      const { relaunches } = b;
      const { writes } = drive;
      assert.deepEqual(await b.session(), ["unchanged"]);
      assert.deepEqual([b.relaunches, drive.writes], [relaunches, writes]);
      assert.equal(readDrive().settings.voiceAgentKey, "F9", "the other computer keeps its own");
      assert.equal(b.get("voiceAgentKey"), "F7");

      // The user picking another one here is an edit like any other.
      b.main.voiceAgentKey = "F6";
      b.storage.set("voiceAgentKey", "F6");
      assert.deepEqual(await b.session(), ["uploaded"]);
      assert.equal(readDrive().settings.voiceAgentKey, "F6");
    }
  );

  await parent.test("a restart waits for a recording, and for a window in use", async (t) => {
    const { Device } = setup();
    const a = new Device("a");
    const b = new Device("b");
    await a.session();
    await b.session();
    await a.start();
    a.store().setOnboardingUseCaseNote("model-a");
    await a.sync.syncNow();

    await b.start();
    const before = b.relaunches;
    b.activity = { busy: true, focused: false };
    assert.equal(await b.sync.syncNow(), "deferred", "even when the user asked for it");
    assert.equal(await b.sync.restoreSettings(), "deferred");
    assert.notEqual(b.get("onboardingUseCaseNote"), "model-a", "nothing is half applied");
    const now = Date.now;
    t.after(() => (Date.now = now));
    Date.now = () => now() + 60_000;
    b.activity = { busy: false, focused: true };
    assert.equal(await b.sync.syncNow({ automatic: true }), "deferred");
    assert.equal(b.relaunches, before);
    assert.equal(await b.sync.syncNow(), "applied");
    assert.equal(b.relaunches, before + 1);
    assert.equal(b.get("onboardingUseCaseNote"), "model-a");
  });

  await parent.test(
    "a save by another computer during the upload is merged, not replaced",
    async (t) => {
      const { drive, readDrive, Device } = setup();
      const a = new Device("a");
      await a.session();
      await a.start();
      a.store().setOnboardingUseCaseNote("model-a");
      drive.beforeWrite = () => {
        const other = readDrive();
        other.settings.customDictionary = '["Theirs"]';
        drive.text = JSON.stringify(other);
        drive.revision++;
      };
      await a.sync.syncNow();
      assert.equal(readDrive().settings.onboardingUseCaseNote, "model-a");
      assert.deepEqual(JSON.parse(readDrive().settings.customDictionary).includes("Theirs"), true);
      assert.deepEqual(words(a), ["Theirs"]);
    }
  );

  await parent.test("stored API keys are never emptied by a computer without them", async (t) => {
    const { readDrive, Device } = setup();
    const a = new Device("a", { apiKeys: { gemini: "test-key-1" } });
    const b = new Device("b");
    await a.start();
    a.sync.setApiKeySyncEnabled(true);
    await a.sync.syncNow();
    const stored = () => readDrive().apiKeys?.getGeminiKey;
    assert.equal(stored(), "test-key-1");
    assert.ok(!a.get("googleSyncState").includes("test-key-1"), "no key in localStorage");

    await b.session();
    b.store().setOnboardingUseCaseNote("model-b");
    await b.sync.syncNow();
    assert.equal(stored(), "test-key-1", "with the option off, they are carried over");
    assert.equal(b.main.apiKeys.gemini, undefined);

    b.sync.setApiKeySyncEnabled(true);
    assert.equal(await b.sync.syncNow(), "applied");
    assert.equal(b.main.apiKeys.gemini, "test-key-1");

    b.main.apiKeys.gemini = "";
    await b.sync.syncNow();
    assert.equal(b.main.apiKeys.gemini, "", "a key removed here stays removed here");
    assert.equal(stored(), "test-key-1");

    b.main.apiKeys.gemini = "test-key-2";
    await b.sync.syncNow();
    assert.equal(stored(), "test-key-2");

    b.sync.setApiKeySyncEnabled(false);
    await b.sync.syncNow();
    assert.equal(readDrive().apiKeys, undefined, "turning it off removes them from the account");
  });

  await parent.test(
    "another Google account starts over instead of inheriting the last one's state",
    async (t) => {
      const { drive, readDrive, Device } = setup();
      const a = new Device("a");
      a.storage.set("onboardingUseCaseNote", "mine");
      await a.session();
      const other = readDrive();
      other.settings.onboardingUseCaseNote = "theirs";
      drive.text = JSON.stringify(other);
      drive.revision++;
      a.email = "work@example.com";
      a.storage.set("onboardingUseCaseNote", "edited");
      await a.session();
      assert.equal(a.get("onboardingUseCaseNote"), "theirs");
    }
  );

  await parent.test("upgrading keeps edits made since the last whole-document sync", async (t) => {
    const { drive, readDrive, Device } = setup();
    drive.text = JSON.stringify({
      version: 1,
      updatedAt: 1234,
      deviceId: "a",
      settings: {
        onboardingUseCaseNote: "synced",
        selectedMicDeviceId: "mic-1",
        futureSetting: "x",
      },
    });
    const a = new Device("a");
    a.storage.set("googleSyncLastRemoteAt", "1234");
    a.storage.set("onboardingUseCaseNote", "edited");
    await a.session();
    assert.equal(readDrive().settings.onboardingUseCaseNote, "edited");
    assert.equal(readDrive().settings.futureSetting, "x", "a newer version's setting is kept");
    assert.equal(readDrive().settings.selectedMicDeviceId, undefined);
    assert.equal(a.get("selectedMicDeviceId"), null);
  });

  await parent.test("Restore replaces lists, and Upload replaces the account's", async (t) => {
    const { readDrive, Device } = setup();
    const a = new Device("a", { dictionary: ["Stored"] });
    await a.session();
    await a.start();
    a.store().setCustomDictionary(["Local"]);
    assert.equal(await a.sync.restoreSettings(), "applied");
    assert.deepEqual(words(a), ["Stored"]);
    a.store().setCustomDictionary(["Local"]);
    assert.equal(await a.sync.uploadSettings(), "uploaded");
    assert.deepEqual(JSON.parse(readDrive().settings.customDictionary), ["Local"]);
  });

  // Modules the store loads on demand are still arriving; let them finish
  // before the server closes.
  await new Promise((resolve) => setTimeout(resolve, 1_000));
});
