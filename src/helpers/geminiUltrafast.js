// Gemini Ultrafast dictation: one multimodal generateContent request carries
// the recording and the cleanup instructions, so the user gets cleaned-up text
// after a single round trip instead of transcribe → send transcript → clean up.
// Ported from GeminiWhisperLite's transcribe_and_refine_single_pass.

const { net } = require("electron");
const debugLogger = require("./debugLogger");
const {
  PROVIDER_ERROR_CODES,
  providerHttpError,
  providerError,
  redactProviderBody,
} = require("./providerHttpErrors");

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta/models";
const DEFAULT_ULTRAFAST_MODEL = "gemini-3.5-flash-lite";

// Formats Gemini documents for inline audio. The renderer converts anything
// else (Chromium's WebM/Opus) to WAV first.
const GEMINI_AUDIO_MIME_TYPES = {
  "audio/wav": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/mpeg": "audio/mp3",
  "audio/mp3": "audio/mp3",
  "audio/aac": "audio/aac",
  "audio/mp4": "audio/aac",
  "audio/ogg": "audio/ogg",
  "audio/flac": "audio/flac",
  "audio/aiff": "audio/aiff",
  "audio/webm": "audio/webm",
};

// Roughly 32 tokens per second of audio go in; speech is ~2.5 words/s, so cap
// the output generously above what the recording could hold. A runaway answer
// or repetition loop then stops instead of running to the model's limit.
function outputTokenBudget(durationSeconds, thinkingAllowance = 0) {
  const seconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 120;
  return Math.min(16384, Math.max(512, Math.ceil(seconds * 12))) + thinkingAllowance;
}

// Gemini counts thinking against maxOutputTokens, so a model that cannot turn
// it off needs room beyond the text, or short dictations end as MAX_TOKENS.
function thinkingTokenAllowance(thinkingConfig) {
  if (!thinkingConfig || typeof thinkingConfig !== "object") return 4096;
  if (thinkingConfig.thinkingBudget === 0 || thinkingConfig.thinkingLevel === "minimal") return 0;
  return 2048;
}

// A request Gemini never answers would hold the dictation forever. Past this
// the renderer falls back to the live transcript or the batch model. Generous:
// a long recording uploads and generates for a while.
function requestTimeoutMs(durationSeconds) {
  const seconds = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 120;
  return Math.min(120_000, Math.round(20_000 + seconds * 500));
}

function extractText(data) {
  const parts = data?.candidates?.[0]?.content?.parts || [];
  return parts
    .filter((part) => typeof part?.text === "string" && !part.thought)
    .map((part) => part.text)
    .join("")
    .trim();
}

async function runGeminiUltrafastDictation(
  {
    audioBuffer,
    mimeType,
    model,
    systemPrompt,
    instruction,
    thinkingConfig,
    durationSeconds,
    apiKey,
    signal,
    timeoutMs = requestTimeoutMs(durationSeconds),
  },
  fetchImpl
) {
  if (!apiKey?.trim()) {
    throw providerError(PROVIDER_ERROR_CODES.KEY_MISSING, {
      provider: "Gemini",
      surface: "transcription",
    });
  }
  const resolvedModel = (model || DEFAULT_ULTRAFAST_MODEL).replace(/^models\//, "");
  const buffer = Buffer.isBuffer(audioBuffer) ? audioBuffer : Buffer.from(audioBuffer);
  const baseMime = String(mimeType || "audio/wav")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const geminiMime = GEMINI_AUDIO_MIME_TYPES[baseMime] || baseMime;

  const generationConfig = {
    temperature: 0,
    maxOutputTokens: outputTokenBudget(durationSeconds, thinkingTokenAllowance(thinkingConfig)),
  };
  if (thinkingConfig && typeof thinkingConfig === "object") {
    generationConfig.thinkingConfig = thinkingConfig;
  }

  const body = {
    ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
    contents: [
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: geminiMime, data: buffer.toString("base64") } },
          { text: instruction },
        ],
      },
    ],
    generationConfig,
  };

  debugLogger.debug(
    "Gemini ultrafast dictation starting",
    { model: resolvedModel, mimeType: geminiMime, audioBytes: buffer.byteLength, durationSeconds },
    "transcription"
  );

  const doFetch = fetchImpl || ((url, init) => net.fetch(url, init));
  const timeout = new AbortController();
  let timer;
  const timedOut = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timeout.abort();
      debugLogger.warn("Gemini ultrafast dictation timed out", { model: resolvedModel, timeoutMs });
      reject(
        Object.assign(new Error(`Gemini Ultrafast did not answer within ${timeoutMs} ms`), {
          code: "TIMEOUT",
        })
      );
    }, timeoutMs);
  });
  try {
    return await Promise.race([
      requestUltrafast({
        doFetch,
        model: resolvedModel,
        apiKey,
        body,
        signal: signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal,
      }),
      timedOut,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function requestUltrafast({ doFetch, model, apiKey, body, signal }) {
  const started = Date.now();
  const response = await doFetch(
    `${GEMINI_API_BASE}/${encodeURIComponent(model)}:generateContent`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(body),
      signal,
    }
  );

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    debugLogger.warn("Gemini ultrafast dictation failed", {
      status: response.status,
      body: redactProviderBody(errorText),
    });
    throw providerHttpError({
      provider: "Gemini",
      model,
      status: response.status,
      body: errorText,
      headers: response.headers,
      surface: "transcription",
    });
  }

  const data = await response.json();
  const candidate = data?.candidates?.[0];
  const finishReason = candidate?.finishReason || null;
  const blockReason = data?.promptFeedback?.blockReason || null;
  const text = extractText(data);

  // Token counts show how much of the prompt Gemini served from its cache.
  const usage = data?.usageMetadata || {};
  debugLogger.info(
    "Gemini ultrafast dictation finished",
    {
      model,
      ms: Date.now() - started,
      finishReason,
      chars: text.length,
      promptTokens: usage.promptTokenCount ?? null,
      cachedTokens: usage.cachedContentTokenCount ?? 0,
      outputTokens: usage.candidatesTokenCount ?? null,
      audioTokens:
        usage.promptTokensDetails?.find?.((d) => d?.modality === "AUDIO")?.tokenCount ?? null,
    },
    "transcription"
  );

  if (blockReason) {
    throw new Error(`Gemini blocked the request (${blockReason})`);
  }
  // Silence is an answer with no text; no answer at all is a failure.
  if (!candidate) throw new Error("Gemini returned no answer");
  return {
    text,
    model,
    finishReason,
    // Anything but a normal end is not the whole dictation: MAX_TOKENS is likely
    // a repetition loop, SAFETY, RECITATION and the like stop mid-text. The
    // renderer falls back to the two-step pipeline.
    truncated: !!finishReason && finishReason !== "STOP",
  };
}

// Opening the connection while the user speaks (GeminiWhisperLite's
// prewarm_connection): a free models.get leaves a pooled TLS connection for
// the dictation request, so it skips the handshake. At most one per interval.
const PREWARM_INTERVAL_MS = 30_000;
const PREWARM_TIMEOUT_MS = 15_000;
let lastPrewarmAt = 0;

async function prewarmGeminiUltrafast({ model, apiKey, now = Date.now() }, fetchImpl) {
  if (!apiKey?.trim()) return { warmed: false, reason: "no-key" };
  if (now - lastPrewarmAt < PREWARM_INTERVAL_MS) return { warmed: false, reason: "recent" };
  lastPrewarmAt = now;
  const resolvedModel = (model || DEFAULT_ULTRAFAST_MODEL).replace(/^models\//, "");
  const doFetch = fetchImpl || ((url, init) => net.fetch(url, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PREWARM_TIMEOUT_MS);
  try {
    const response = await doFetch(`${GEMINI_API_BASE}/${encodeURIComponent(resolvedModel)}`, {
      method: "GET",
      headers: { "x-goog-api-key": apiKey },
      signal: controller.signal,
    });
    // The body is drained so the connection goes back to the pool.
    await response.text().catch(() => "");
    return { warmed: response.ok, status: response.status };
  } catch (error) {
    debugLogger.debug("Gemini ultrafast prewarm failed (non-fatal)", { error: error?.message });
    return { warmed: false, reason: "error" };
  } finally {
    clearTimeout(timer);
  }
}

function resetPrewarmForTests() {
  lastPrewarmAt = 0;
  modelListCache = null;
}

// The models the user's key can run Ultrafast on, read from Google's model
// list so a new Gemini shows up without an app update. Ultrafast needs a
// general multimodal chat model: one that takes audio with a system prompt in
// generateContent. The list has no audio flag, so the specialised families
// (speech output, images, embeddings, Live, transcription, agents) are left
// out by name.
const MODEL_LIST_URL = `${GEMINI_API_BASE}?pageSize=1000`;
const MODEL_LIST_TIMEOUT_MS = 10_000;
const MODEL_LIST_TTL_MS = 10 * 60_000;
const EXCLUDED_MODEL_PATTERN =
  /(embedding|tts|image|imagen|veo|live|native-audio|audio-dialog|transcribe|computer-use|customtools|robotics|aqa|learnlm|deep-research)/i;
let modelListCache = null;

function isUltrafastCapableModel(model) {
  const id = String(model?.name || "").replace(/^models\//, "");
  if (!/^gemini-\d/.test(id)) return false;
  if (EXCLUDED_MODEL_PATTERN.test(id)) return false;
  const methods = model?.supportedGenerationMethods;
  return Array.isArray(methods) && methods.includes("generateContent");
}

// "gemini-3.5-flash-lite" → [3, 5]; a model with no version sorts last.
function modelVersion(id) {
  const match = /^gemini-(\d+)(?:\.(\d+))?/.exec(id);
  return match ? [Number(match[1]), Number(match[2] || 0)] : [-1, -1];
}

// Newest generation first; within one, stable before preview, then by name.
function compareUltrafastModels(a, b) {
  const [aMajor, aMinor] = modelVersion(a.id);
  const [bMajor, bMinor] = modelVersion(b.id);
  if (aMajor !== bMajor) return bMajor - aMajor;
  if (aMinor !== bMinor) return bMinor - aMinor;
  const aPreview = /preview|exp/i.test(a.id);
  const bPreview = /preview|exp/i.test(b.id);
  if (aPreview !== bPreview) return aPreview ? 1 : -1;
  return a.id.localeCompare(b.id);
}

function parseUltrafastModels(payload) {
  const seen = new Set();
  const models = [];
  for (const model of Array.isArray(payload?.models) ? payload.models : []) {
    if (!isUltrafastCapableModel(model)) continue;
    const id = model.name.replace(/^models\//, "");
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({ id, name: String(model.displayName || "").trim() || id });
  }
  // A pinned build ("gemini-2.0-flash-001") repeats its alias; keep the alias.
  return models
    .filter((m) => !(/-\d{3}$/.test(m.id) && seen.has(m.id.replace(/-\d{3}$/, ""))))
    .sort(compareUltrafastModels);
}

/**
 * Lists the Gemini models this key can use for Ultrafast. Never throws: a
 * missing key, a refused key, a timeout or an odd answer returns
 * `{ models: null, reason }`, and the picker keeps its built-in list.
 */
async function listGeminiUltrafastModels({ apiKey, now = Date.now() } = {}, fetchImpl) {
  const key = apiKey?.trim();
  if (!key) return { models: null, reason: "no-key" };
  if (modelListCache && modelListCache.key === key && now - modelListCache.at < MODEL_LIST_TTL_MS) {
    return { models: modelListCache.models, cached: true };
  }
  const doFetch = fetchImpl || ((url, init) => net.fetch(url, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_LIST_TIMEOUT_MS);
  try {
    const response = await doFetch(MODEL_LIST_URL, {
      method: "GET",
      headers: { Accept: "application/json", "x-goog-api-key": key },
      redirect: "error",
      signal: controller.signal,
    });
    if (!response.ok) {
      await response.text().catch(() => "");
      debugLogger.debug("Gemini model list failed", { status: response.status });
      return { models: null, reason: "status", status: response.status };
    }
    const models = parseUltrafastModels(await response.json());
    if (models.length === 0) return { models: null, reason: "empty" };
    modelListCache = { key, at: now, models };
    return { models };
  } catch (error) {
    debugLogger.debug("Gemini model list failed (non-fatal)", { error: error?.message });
    return { models: null, reason: error?.name === "AbortError" ? "timeout" : "error" };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  runGeminiUltrafastDictation,
  prewarmGeminiUltrafast,
  listGeminiUltrafastModels,
  parseUltrafastModels,
  resetPrewarmForTests,
  DEFAULT_ULTRAFAST_MODEL,
  outputTokenBudget,
  requestTimeoutMs,
};
