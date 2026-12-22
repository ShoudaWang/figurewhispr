const test = require("node:test");
const assert = require("node:assert/strict");
const {
  runGeminiUltrafastDictation,
  prewarmGeminiUltrafast,
  resetPrewarmForTests,
  outputTokenBudget,
  requestTimeoutMs,
} = require("../../src/helpers/geminiUltrafast");

const AUDIO = Buffer.from("fake-wav-bytes");

function makeFetch(response, { ok = true, status = 200 } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok,
      status,
      headers: new Map(),
      json: async () => response,
      text: async () => JSON.stringify(response),
    };
  };
  return { fetchImpl, calls };
}

const base = {
  audioBuffer: AUDIO,
  mimeType: "audio/wav",
  model: "gemini-3.5-flash-lite",
  systemPrompt: "Clean up the transcript.",
  instruction: "Transcribe and clean up the audio.",
  durationSeconds: 10,
  apiKey: "k1",
};

test("sends audio and cleanup prompt in one generateContent request", async () => {
  const { fetchImpl, calls } = makeFetch({
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "Hello there." }] } }],
  });

  const result = await runGeminiUltrafastDictation(
    { ...base, thinkingConfig: { thinkingLevel: "minimal", includeThoughts: false } },
    fetchImpl
  );

  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent"
  );
  assert.equal(calls[0].init.headers["x-goog-api-key"], "k1");
  const body = JSON.parse(calls[0].init.body);
  assert.deepEqual(body.systemInstruction, { parts: [{ text: "Clean up the transcript." }] });
  const [audioPart, textPart] = body.contents[0].parts;
  assert.equal(audioPart.inlineData.mimeType, "audio/wav");
  assert.equal(audioPart.inlineData.data, AUDIO.toString("base64"));
  assert.equal(textPart.text, "Transcribe and clean up the audio.");
  assert.equal(body.generationConfig.temperature, 0);
  assert.deepEqual(body.generationConfig.thinkingConfig, {
    thinkingLevel: "minimal",
    includeThoughts: false,
  });
  assert.deepEqual(result, {
    text: "Hello there.",
    model: "gemini-3.5-flash-lite",
    finishReason: "STOP",
    truncated: false,
  });
});

test("omits the system instruction for verbatim transcription", async () => {
  const { fetchImpl, calls } = makeFetch({
    candidates: [{ finishReason: "STOP", content: { parts: [{ text: "raw words" }] } }],
  });
  await runGeminiUltrafastDictation({ ...base, systemPrompt: null }, fetchImpl);
  const body = JSON.parse(calls[0].init.body);
  assert.equal(body.systemInstruction, undefined);
  assert.equal(body.generationConfig.thinkingConfig, undefined);
});

test("skips thought parts and flags output cut off by the token cap", async () => {
  const { fetchImpl } = makeFetch({
    candidates: [
      {
        finishReason: "MAX_TOKENS",
        content: { parts: [{ text: "thinking…", thought: true }, { text: "partial" }] },
      },
    ],
  });
  const result = await runGeminiUltrafastDictation(base, fetchImpl);
  assert.equal(result.text, "partial");
  assert.equal(result.truncated, true);
});

test("rejects a missing API key without calling the API", async () => {
  const { fetchImpl, calls } = makeFetch({});
  await assert.rejects(runGeminiUltrafastDictation({ ...base, apiKey: "" }, fetchImpl));
  assert.equal(calls.length, 0);
});

test("surfaces HTTP failures as provider errors", async () => {
  const { fetchImpl } = makeFetch(
    { error: { message: "API key not valid", status: "INVALID_ARGUMENT" } },
    { ok: false, status: 400 }
  );
  await assert.rejects(runGeminiUltrafastDictation(base, fetchImpl));
});

test("output budget scales with the recording and stays bounded", () => {
  assert.equal(outputTokenBudget(1), 512);
  assert.equal(outputTokenBudget(100), 1200);
  assert.equal(outputTokenBudget(100000), 16384);
  assert.equal(outputTokenBudget(null), 1440);
});

test("prewarm opens the connection with a free models.get for the dictation model", async () => {
  resetPrewarmForTests();
  const { fetchImpl, calls } = makeFetch({ name: "models/gemini-3.5-flash-lite" });

  const result = await prewarmGeminiUltrafast(
    { model: "models/gemini-3.5-flash-lite", apiKey: "k1", now: 1_000_000 },
    fetchImpl
  );

  assert.deepEqual(result, { warmed: true, status: 200 });
  assert.equal(calls.length, 1);
  assert.equal(
    calls[0].url,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite"
  );
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.headers["x-goog-api-key"], "k1");
});

test("prewarm runs at most once per 30 seconds and never without a key", async () => {
  resetPrewarmForTests();
  const { fetchImpl, calls } = makeFetch({});

  await prewarmGeminiUltrafast({ model: "m", apiKey: "", now: 1_000_000 }, fetchImpl);
  await prewarmGeminiUltrafast({ model: "m", apiKey: "k1", now: 1_000_000 }, fetchImpl);
  const again = await prewarmGeminiUltrafast(
    { model: "m", apiKey: "k1", now: 1_020_000 },
    fetchImpl
  );
  await prewarmGeminiUltrafast({ model: "m", apiKey: "k1", now: 1_031_000 }, fetchImpl);

  assert.equal(again.reason, "recent");
  assert.equal(calls.length, 2);
});

test("a failed prewarm is quiet", async () => {
  resetPrewarmForTests();
  const result = await prewarmGeminiUltrafast({ model: "m", apiKey: "k1" }, async () => {
    throw new Error("offline");
  });
  assert.deepEqual(result, { warmed: false, reason: "error" });
});

test("a request Gemini never answers times out so the dictation can fall back", async () => {
  let signal;
  const fetchImpl = (_url, init) => {
    signal = init.signal;
    return new Promise(() => {});
  };

  await assert.rejects(
    runGeminiUltrafastDictation({ ...base, timeoutMs: 20 }, fetchImpl),
    (error) => error.code === "TIMEOUT"
  );
  assert.equal(signal.aborted, true, "the hung request is aborted");
});

test("the request timeout grows with the recording and is capped", () => {
  assert.equal(requestTimeoutMs(10), 25_000);
  assert.equal(requestTimeoutMs(undefined), 80_000);
  assert.equal(requestTimeoutMs(600), 120_000);
});

const {
  listGeminiUltrafastModels,
  parseUltrafastModels,
} = require("../../src/helpers/geminiUltrafast");

const LIST = {
  models: [
    {
      name: "models/gemini-3.5-flash-lite",
      displayName: "Gemini 3.5 Flash-Lite",
      supportedGenerationMethods: ["generateContent", "countTokens"],
    },
    {
      name: "models/gemini-4-flash",
      displayName: "Gemini 4 Flash",
      supportedGenerationMethods: ["generateContent"],
    },
    {
      name: "models/gemini-4-pro-preview",
      displayName: "Gemini 4 Pro Preview",
      supportedGenerationMethods: ["generateContent"],
    },
    {
      name: "models/gemini-4-pro",
      displayName: "Gemini 4 Pro",
      supportedGenerationMethods: ["generateContent"],
    },
    {
      name: "models/gemini-2.0-flash",
      displayName: "Gemini 2.0 Flash",
      supportedGenerationMethods: ["generateContent"],
    },
    {
      name: "models/gemini-2.0-flash-001",
      displayName: "Gemini 2.0 Flash 001",
      supportedGenerationMethods: ["generateContent"],
    },
    {
      name: "models/gemini-3.5-flash-preview-tts",
      displayName: "TTS",
      supportedGenerationMethods: ["generateContent"],
    },
    {
      name: "models/gemini-3.5-transcribe-live",
      displayName: "Live",
      supportedGenerationMethods: ["bidiGenerateContent"],
    },
    {
      name: "models/gemini-3.5-transcribe",
      displayName: "Transcribe",
      supportedGenerationMethods: ["generateContent"],
    },
    {
      name: "models/gemini-3-flash-image",
      displayName: "Image",
      supportedGenerationMethods: ["generateContent"],
    },
    {
      name: "models/gemini-embedding-002",
      displayName: "Embedding",
      supportedGenerationMethods: ["embedContent"],
    },
    {
      name: "models/gemini-flash-latest",
      displayName: "Latest",
      supportedGenerationMethods: ["generateContent"],
    },
    {
      name: "models/gemma-4-31b-it",
      displayName: "Gemma",
      supportedGenerationMethods: ["generateContent"],
    },
  ],
};

test("model list keeps general Gemini chat models, newest first, stable before preview", () => {
  assert.deepEqual(
    parseUltrafastModels(LIST).map((m) => m.id),
    [
      "gemini-4-flash",
      "gemini-4-pro",
      "gemini-4-pro-preview",
      "gemini-3.5-flash-lite",
      "gemini-2.0-flash",
    ]
  );
  assert.equal(parseUltrafastModels(LIST)[0].name, "Gemini 4 Flash");
  assert.deepEqual(parseUltrafastModels({}), []);
});

test("model list asks Google with the key and caches the answer per key", async () => {
  resetPrewarmForTests();
  const { fetchImpl, calls } = makeFetch(LIST);
  const first = await listGeminiUltrafastModels({ apiKey: "k1", now: 1000 }, fetchImpl);
  assert.equal(first.models[0].id, "gemini-4-flash");
  assert.match(calls[0].url, /\/v1beta\/models\?pageSize=1000$/);
  assert.equal(calls[0].init.headers["x-goog-api-key"], "k1");
  assert.equal(calls[0].init.redirect, "error");

  const again = await listGeminiUltrafastModels({ apiKey: "k1", now: 2000 }, fetchImpl);
  assert.equal(again.cached, true);
  assert.equal(calls.length, 1);

  await listGeminiUltrafastModels({ apiKey: "k2", now: 2000 }, fetchImpl);
  assert.equal(calls.length, 2, "a different key is asked again");
  await listGeminiUltrafastModels({ apiKey: "k2", now: 2000 + 11 * 60_000 }, fetchImpl);
  assert.equal(calls.length, 3, "the cache expires");
});

test("model list never throws: no key, refused key, network error and empty list fall back", async () => {
  resetPrewarmForTests();
  assert.deepEqual(await listGeminiUltrafastModels({ apiKey: " " }), {
    models: null,
    reason: "no-key",
  });

  const refused = makeFetch({ error: {} }, { ok: false, status: 400 });
  const status = await listGeminiUltrafastModels({ apiKey: "bad" }, refused.fetchImpl);
  assert.equal(status.models, null);
  assert.equal(status.status, 400);

  const failing = async () => {
    throw new Error("offline");
  };
  assert.deepEqual(await listGeminiUltrafastModels({ apiKey: "k" }, failing), {
    models: null,
    reason: "error",
  });

  const empty = makeFetch({ models: [] });
  assert.deepEqual(await listGeminiUltrafastModels({ apiKey: "k" }, empty.fetchImpl), {
    models: null,
    reason: "empty",
  });
});

test("an answer Gemini stopped for any reason but the end is not the whole dictation", async () => {
  for (const finishReason of ["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "OTHER"]) {
    const { fetchImpl } = makeFetch({
      candidates: [{ finishReason, content: { parts: [{ text: "partial" }] } }],
    });
    assert.equal((await runGeminiUltrafastDictation(base, fetchImpl)).truncated, true);
  }
});

test("no answer at all is a failure; an answer without text is silence", async () => {
  await assert.rejects(runGeminiUltrafastDictation(base, makeFetch({}).fetchImpl), /no answer/);
  const silent = makeFetch({ candidates: [{ finishReason: "STOP" }] });
  const result = await runGeminiUltrafastDictation(base, silent.fetchImpl);
  assert.equal(result.text, "");
  assert.equal(result.truncated, false);
});

test("a model that can't turn thinking off gets tokens for it beyond the text", async () => {
  const budget = async (thinkingConfig) => {
    const { fetchImpl, calls } = makeFetch({ candidates: [{ finishReason: "STOP" }] });
    await runGeminiUltrafastDictation({ ...base, durationSeconds: 1, thinkingConfig }, fetchImpl);
    return JSON.parse(calls[0].init.body).generationConfig.maxOutputTokens;
  };
  assert.equal(await budget({ thinkingLevel: "minimal" }), 512);
  assert.equal(await budget({ thinkingBudget: 0 }), 512);
  assert.equal(await budget({ thinkingLevel: "low" }), 512 + 2048);
  assert.equal(await budget(undefined), 512 + 4096);
});
