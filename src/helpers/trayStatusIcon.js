// What the tray icon shows about the app: idle, listening (dictation or the
// voice assistant has the mic), processing (turning a recording into text), or
// a meeting being recorded. Electron-free and pure, so it is unit-tested.

const TRAY_STATUS = Object.freeze({
  IDLE: "idle",
  LISTENING: "listening",
  PROCESSING: "processing",
  MEETING: "meeting",
});

// Badge colors as [r, g, b]: red is the usual "recording" light.
const TRAY_STATUS_COLORS = Object.freeze({
  [TRAY_STATUS.LISTENING]: [229, 72, 77],
  [TRAY_STATUS.PROCESSING]: [245, 165, 36],
  [TRAY_STATUS.MEETING]: [142, 78, 198],
});

/**
 * The one status the tray shows. What the user is doing right now wins:
 * speaking, then waiting on their text, then a meeting running behind it.
 */
function resolveTrayStatus({ dictation, agentVoice, meetingRecording } = {}) {
  if (dictation === "preparing" || dictation === "recording" || agentVoice === "recording") {
    return TRAY_STATUS.LISTENING;
  }
  if (dictation === "processing" || agentVoice === "transcribing") {
    return TRAY_STATUS.PROCESSING;
  }
  if (meetingRecording) return TRAY_STATUS.MEETING;
  return TRAY_STATUS.IDLE;
}

/**
 * Draws a status dot with a white ring in the bottom-right corner of a square
 * icon bitmap and returns the new bitmap. `bitmap` is Electron's raw
 * `toBitmap()` data: 4 bytes a pixel in BGRA order, premultiplied alpha. The
 * dot covers about 60% of the icon's width so it still reads at 16 px.
 */
function drawStatusBadge(bitmap, size, [r, g, b]) {
  const out = Buffer.from(bitmap);
  const radius = size * 0.3;
  const ring = Math.max(1, size / 16);
  const cx = size - radius - 0.5;
  const cy = size - radius - 0.5;
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const distance = Math.hypot(x - cx, y - cy);
      // Antialiased coverage of the whole badge (ring included) and of the dot.
      const outer = clamp01(radius + 0.5 - distance);
      if (outer <= 0) continue;
      const inner = clamp01(radius - ring + 0.5 - distance);
      // Ring is white; the dot inside it takes the status color.
      const red = 255 + (r - 255) * inner;
      const green = 255 + (g - 255) * inner;
      const blue = 255 + (b - 255) * inner;
      const i = (y * size + x) * 4;
      const keep = 1 - outer;
      out[i] = Math.round(blue * outer + out[i] * keep);
      out[i + 1] = Math.round(green * outer + out[i + 1] * keep);
      out[i + 2] = Math.round(red * outer + out[i + 2] * keep);
      out[i + 3] = Math.round(255 * outer + out[i + 3] * keep);
    }
  }
  return out;
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

module.exports = { TRAY_STATUS, TRAY_STATUS_COLORS, resolveTrayStatus, drawStatusBadge };
