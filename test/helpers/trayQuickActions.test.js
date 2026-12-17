const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const createdBitmaps = [];
const fakeNativeImage = {
  createFromBitmap: (bitmap, { width, height }) => {
    createdBitmaps.push({ bitmap, width, height });
    return { kind: "badged", bitmap };
  },
};

const originalLoad = Module._load;
Module._load = function loadTrayWithStubs(request, parent, isMain) {
  if (request === "electron")
    return { Tray: class {}, Menu: {}, nativeImage: fakeNativeImage, app: {} };
  if (request === "./debugLogger") return { info: () => undefined, debug: () => undefined };
  if (request === "./dockManager") return {};
  if (request === "./i18nMain") return { i18nMain: { t: (key) => key } };
  return originalLoad.call(this, request, parent, isMain);
};
const TrayManager = require("../../src/helpers/tray");
Module._load = originalLoad;

function createTrayManager(calls, { dictating = false, meetingRefusal = null } = {}) {
  const trayManager = new TrayManager();
  trayManager.windowManager = {
    isDictationPanelVisible: () => false,
    isDictating: () => dictating,
    sendStartDictation: () => calls.push("start-dictation"),
    sendStopDictation: () => calls.push("stop-dictation"),
    openAgentWindow: () => calls.push("assistant"),
    startManualMeeting: () => calls.push("meeting"),
    getMeetingRecordingRefusal: () => meetingRefusal,
    bringDictationPanelToCursorDisplay: () => {
      calls.push("move-here");
      return true;
    },
  };
  return trayManager;
}

test("the tray offers to bring the dictation panel to the current screen", () => {
  const calls = [];
  const trayManager = createTrayManager(calls);
  let menuUpdates = 0;
  trayManager.updateTrayMenu = () => (menuUpdates += 1);
  const item = trayManager
    .buildContextMenuTemplate()
    .find((entry) => entry.label === "tray.moveDictationHere");

  assert.ok(item);
  item.click();
  assert.deepEqual(calls, ["move-here"]);
  assert.equal(menuUpdates, 1, "the Show/Hide label follows the now-shown panel");
});

test("the tray menu leads with the dictation pill's quick actions", () => {
  const calls = [];
  const [listen, assistant, meeting, separator] =
    createTrayManager(calls).buildContextMenuTemplate();

  assert.deepEqual(
    [listen.label, assistant.label, meeting.label, separator.type],
    [
      "app.commandMenu.startListening",
      "app.commandMenu.askAssistant",
      "app.commandMenu.startMeetingRecording",
      "separator",
    ]
  );

  listen.click();
  assistant.click();
  meeting.click();
  // Each starts in the main process; the assistant opens its own window.
  assert.deepEqual(calls, ["start-dictation", "assistant", "meeting"]);
});

test("the tray's listen item stops the recording it reflects", () => {
  const calls = [];
  const [listen] = createTrayManager(calls, { dictating: true }).buildContextMenuTemplate();

  assert.equal(listen.label, "app.commandMenu.stopListening");
  listen.click();
  assert.deepEqual(calls, ["stop-dictation"]);
});

test("the tray's meeting item is disabled while the org refuses meeting recording", () => {
  const meetingItem = (meetingRefusal) =>
    createTrayManager([], { meetingRefusal }).buildContextMenuTemplate()[2];

  assert.equal(meetingItem(null).enabled, true);
  assert.equal(meetingItem({ code: "POLICY_MEETING_RECORDING_DISABLED" }).enabled, false);
  assert.equal(meetingItem({ code: "POLICY_UNRESOLVABLE" }).enabled, false);
});

test("the tray icon and tooltip follow the app's status", () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    const trayManager = createTrayManager([]);
    let status = "idle";
    trayManager.windowManager.getTrayStatus = () => status;
    const images = [];
    const tooltips = [];
    trayManager.tray = {
      setImage: (image) => images.push(image),
      setToolTip: (text) => tooltips.push(text),
    };
    const base = {
      kind: "base",
      resize: ({ width, height }) => ({ toBitmap: () => Buffer.alloc(width * height * 4) }),
    };
    trayManager.baseIcon = base;
    createdBitmaps.length = 0;

    trayManager.updateTrayStatus();
    assert.deepEqual(images, [], "a new tray already shows the plain icon");
    assert.equal(tooltips.at(-1), "tray.tooltip");

    status = "listening";
    trayManager.updateTrayStatus();
    assert.equal(images.at(-1).kind, "badged");
    assert.equal(tooltips.at(-1), "tray.tooltip (tray.status.listening)");
    assert.equal(createdBitmaps.at(-1).width, 32);

    // The same status isn't redrawn or set again.
    trayManager.updateTrayStatus();
    assert.equal(images.length, 1);

    status = "processing";
    trayManager.updateTrayStatus();
    status = "listening";
    trayManager.updateTrayStatus();
    assert.equal(createdBitmaps.length, 2, "each status icon is drawn once");
    assert.equal(images.at(-1), images[0]);

    status = "idle";
    trayManager.updateTrayStatus();
    assert.equal(images.at(-1), base);
  } finally {
    Object.defineProperty(process, "platform", originalPlatform);
  }
});
