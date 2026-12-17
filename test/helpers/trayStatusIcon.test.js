const test = require("node:test");
const assert = require("node:assert/strict");

const {
  TRAY_STATUS,
  TRAY_STATUS_COLORS,
  resolveTrayStatus,
  drawStatusBadge,
} = require("../../src/helpers/trayStatusIcon");

test("the tray shows listening, then processing, then a meeting, then idle", () => {
  const cases = [
    [{}, TRAY_STATUS.IDLE],
    [{ dictation: "idle", agentVoice: "idle" }, TRAY_STATUS.IDLE],
    [{ dictation: "preparing" }, TRAY_STATUS.LISTENING],
    [{ dictation: "recording" }, TRAY_STATUS.LISTENING],
    [{ agentVoice: "recording" }, TRAY_STATUS.LISTENING],
    [{ dictation: "processing" }, TRAY_STATUS.PROCESSING],
    [{ agentVoice: "transcribing" }, TRAY_STATUS.PROCESSING],
    [{ meetingRecording: true }, TRAY_STATUS.MEETING],
    // What the user is doing now wins over a meeting running behind it.
    [{ dictation: "recording", meetingRecording: true }, TRAY_STATUS.LISTENING],
    [{ dictation: "processing", meetingRecording: true }, TRAY_STATUS.PROCESSING],
    [{ dictation: "processing", agentVoice: "recording" }, TRAY_STATUS.LISTENING],
  ];
  for (const [input, expected] of cases) {
    assert.equal(resolveTrayStatus(input), expected, JSON.stringify(input));
  }
});

function pixel(bitmap, size, x, y) {
  const i = (y * size + x) * 4;
  return { b: bitmap[i], g: bitmap[i + 1], r: bitmap[i + 2], a: bitmap[i + 3] };
}

test("the badge is a colored dot with a white ring in the bottom-right corner", () => {
  const size = 32;
  // A fully transparent icon, so only the badge shows.
  const blank = Buffer.alloc(size * size * 4);
  const [r, g, b] = TRAY_STATUS_COLORS[TRAY_STATUS.LISTENING];
  const badged = drawStatusBadge(blank, size, [r, g, b]);

  assert.equal(badged.length, blank.length);
  assert.equal(
    blank.every((byte) => byte === 0),
    true,
    "the input is left untouched"
  );

  // The dot's middle is the status color, opaque.
  const center = Math.round(size - size * 0.3 - 0.5);
  assert.deepEqual(pixel(badged, size, center, center), { r, g, b, a: 255 });
  // Just inside the badge's edge is the white ring.
  const ringPixel = pixel(badged, size, center, size - 1);
  assert.deepEqual(ringPixel, { r: 255, g: 255, b: 255, a: 255 });
  // The top-left of the icon is not drawn on.
  assert.deepEqual(pixel(badged, size, 2, 2), { r: 0, g: 0, b: 0, a: 0 });
});

test("the badge covers the icon under it", () => {
  const size = 16;
  const icon = Buffer.alloc(size * size * 4, 255);
  const badged = drawStatusBadge(icon, size, [0, 0, 0]);
  const center = Math.round(size - size * 0.3 - 0.5);
  assert.deepEqual(pixel(badged, size, center, center), { r: 0, g: 0, b: 0, a: 255 });
  assert.deepEqual(pixel(badged, size, 0, 0), { r: 255, g: 255, b: 255, a: 255 });
});
