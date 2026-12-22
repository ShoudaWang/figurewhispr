// Ultrafast dictation mode has its own live preview model, kept apart from the
// Standard mode's transcription setup so switching modes keeps both. The
// dictation pipeline reads transcription settings through
// withUltrafastTranscription(), which swaps in the preview model while
// Ultrafast is on: the live preview, and the transcript the pipeline falls back
// to when the Ultrafast request fails, both come from it. Its language hint (the
// languages the user speaks) reaches Gemini the same way. Pure module.
import { getRegistryData } from "../models/registryData.js";
import { STREAMING_ONLY_PROVIDERS } from "./transcriptionRoute.ts";

export const ULTRAFAST_PREVIEW_OFF = "off";
export const ULTRAFAST_PREVIEW_DEFAULT = "gemini/gemini-3.5-transcribe-live";
// With the preview off, a failed Ultrafast request falls back to transcribing
// the finished recording with Gemini's batch model, on the same Gemini key.
export const ULTRAFAST_BATCH_FALLBACK = { provider: "gemini", model: "gemini-3.5-transcribe" };

export function formatUltrafastPreview(provider, model) {
  return provider && model ? `${provider}/${model}` : ULTRAFAST_PREVIEW_OFF;
}

/** Returns `{ provider, model }`, or null when the preview is off or unset. */
export function parseUltrafastPreview(value) {
  if (typeof value !== "string") return null;
  const slash = value.indexOf("/");
  if (slash <= 0 || slash === value.length - 1) return null;
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
}

/** The streaming transcription models a live preview can use, from the registry. */
export function getUltrafastPreviewOptions(registry = getRegistryData()) {
  const options = [];
  for (const provider of registry?.transcriptionProviders ?? []) {
    for (const model of provider.models ?? []) {
      if (!model.streaming) continue;
      options.push({
        value: formatUltrafastPreview(provider.id, model.id),
        provider: provider.id,
        providerName: provider.name,
        model: model.id,
        modelName: model.name,
      });
    }
  }
  return options;
}

// Gemini models newer than the app's catalog, offered while Google's own
// list can't be read. Google's Gemini 4 line (all GA in November 2026, audio
// input, generateContent); newest first. Google's live list replaces this.
export const ULTRAFAST_FALLBACK_MODELS = [
  { id: "gemini-4-neon", name: "Gemini 4 Neon" },
  { id: "gemini-4-carbon", name: "Gemini 4 Carbon" },
  { id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
];

/**
 * The final text models to offer. With the list Google returned for the user's
 * key (`liveModels`, newest first), that list is the offer: it is what the key
 * can actually run, so a new Gemini appears without an app update. Without it
 * (no key yet, offline, a refused key), the built-in catalog's Gemini chat
 * models are the fallback, after the newer Geminis the catalog doesn't carry
 * yet. Models the catalog knows keep its names; the saved model always stays
 * listed, so the picker never shows an empty value.
 *
 * @param {{
 *   liveModels?: Array<{ id: string, name?: string }> | null,
 *   selected?: string,
 *   registry?: any,
 * }} [options]
 * @returns {Array<{ id: string, name: string }>}
 */
export function getUltrafastModelOptions({
  liveModels,
  selected,
  registry = getRegistryData(),
} = {}) {
  /** @type {Array<{ id: string, name: string }>} */
  const catalog = ((registry?.cloudProviders ?? []).find((p) => p.id === "gemini")?.models ?? [])
    .filter((m) => m.id.startsWith("gemini-"))
    .map((m) => ({ id: m.id, name: m.name }));
  const catalogNames = new Map(catalog.map((m) => [m.id, m.name]));
  const fallback = [
    ...ULTRAFAST_FALLBACK_MODELS.filter((m) => !catalogNames.has(m.id)),
    ...catalog,
  ];
  const known = new Map(fallback.map((m) => [m.id, m.name]));
  const options =
    Array.isArray(liveModels) && liveModels.length
      ? liveModels.map((m) => ({ id: m.id, name: catalogNames.get(m.id) || m.name || m.id }))
      : fallback;
  if (selected && !options.some((m) => m.id === selected)) {
    options.unshift({ id: selected, name: known.get(selected) || selected });
  }
  return options;
}

/** The language codes in the Ultrafast language hint, in order, without repeats. */
export function parseUltrafastLanguages(value) {
  if (typeof value !== "string") return [];
  const codes = value
    .split(",")
    .map((code) => code.trim())
    .filter((code) => code && code !== "auto");
  return [...new Set(codes)];
}

export function formatUltrafastLanguages(codes) {
  return parseUltrafastLanguages((codes ?? []).join(",")).join(",");
}

/**
 * The language sentence for the Ultrafast instruction. One language names it;
 * several also allow switching mid-sentence and forbid translating. A chosen
 * Chinese script is stated outright: without it Gemini writes mixed
 * English/Chinese speech in Traditional characters.
 */
export function buildUltrafastLanguageClause(codes, getLabel = (code) => code) {
  const list = parseUltrafastLanguages((codes ?? []).join(","));
  if (!list.length) return "";
  const labels = list.map((code) => getLabel(code) || code);
  let clause =
    list.length === 1
      ? ` The primary spoken language is ${labels[0]}.`
      : ` The speaker uses ${joinLabels(labels)}, and may switch between them mid-sentence.` +
        " Write each part in the language it was spoken; never translate.";
  const simplified = list.includes("zh-CN");
  const traditional = list.includes("zh-TW");
  if (simplified !== traditional) {
    clause += ` Write any Chinese in ${simplified ? "Simplified" : "Traditional"} characters with Chinese punctuation.`;
  }
  return clause;
}

// Han and kana, and CJK/full-width punctuation (，。！？：；、「」（）). Hangul is left
// out: Korean puts spaces between words.
const CJK_SPACED =
  /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}　-〿＀-￯])[ \t 　]+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}　-〿＀-￯])/gu;

/**
 * Removes the spaces Gemini sometimes puts between Chinese or Japanese words
 * ("在大人 的 陪同下 ， 一起"), as if word-segmenting. Spaces between CJK and
 * Latin text or digits ("需要 34 个小时") stay.
 */
export function collapseCjkSpaces(text) {
  if (typeof text !== "string" || !text) return text;
  return text.replace(CJK_SPACED, "$1");
}

// uh, uhh, uhm, um, umm, erm, as whole words. Lowercase or capitalized only,
// so an acronym like "UM" stays; "uh-huh" stays too. "ah" and "er" are left
// alone: they can be real words. A plain "um" after a number is a unit
// ("10 um"), and in some languages it is an ordinary word, so there only the
// drawn-out "umm" counts.
const UM = String.raw`(?<!\d[ \t]?)[Uu]m+`;
const DRAWN_OUT_UM = String.raw`[Uu]mm+`;

function buildFillerPatterns(um) {
  const filler = String.raw`(?<![\p{L}\p{N}'’-])(?:[Uu]h+m*|${um}|[Ee]rm+)(?![\p{L}\p{N}'’-])`;
  // The punctuation a filler drags along: "uh," "uh…" "uh...".
  const trailing = String.raw`(?:[ \t]*(?:,|\.{3}|…))?`;
  const run = String.raw`(?:${filler}${trailing}[ \t]*)+`;
  return {
    any: new RegExp(filler, "u"),
    // A sentence of nothing but fillers: "I think so. Uh. Yes."
    wholeSentence: new RegExp(String.raw`(?<=^|[.!?\n])[ \t]*${run}[.!?]+(?=\s|$)`, "gu"),
    betweenCommas: new RegExp(String.raw`,[ \t]*${filler}[ \t]*(?:,|\.{3}|…)[ \t]*`, "gu"),
    openingSentence: new RegExp(String.raw`(^|[.!?][ \t]+|\n[ \t]*)${run}(\p{Ll})?`, "gu"),
    beforeEnd: new RegExp(String.raw`,?[ \t]*${filler}[ \t]*(?=[.!?]+(?:[\s"'”’)\]]|$)|$)`, "gmu"),
    inside: new RegExp(String.raw`[ \t]+${filler}${trailing}(?=[ \t])`, "gu"),
  };
}

const FILLERS = buildFillerPatterns(UM);
const FILLERS_WITHOUT_UM = buildFillerPatterns(DRAWN_OUT_UM);

// German "um" (around, in order to), Portuguese and Galician "um" (a, one),
// Icelandic "um" (about).
const UM_IS_A_WORD = new Set(["de", "pt", "gl", "is"]);
const UM_LANGUAGE_WORDS =
  /(?<![\p{L}\p{N}])(?:der|das|und|ist|nicht|zu|ein|eine|mit|ich|wir|que|não|uma|para|são|está|eu|você|og|að|ekki)(?![\p{L}\p{N}])/iu;

function umIsAFiller(text, languages) {
  const bases = languages.map((code) => String(code).toLowerCase().split("-")[0]);
  const risky = bases.filter((base) => UM_IS_A_WORD.has(base));
  if (bases.length && !risky.length) return true;
  if (risky.length && risky.length === bases.length) return false;
  // Detection was left on, or one of several languages has the word: judge the text.
  return !UM_LANGUAGE_WORDS.test(text);
}

/**
 * Removes the "uh"/"um" fillers Polished Ultrafast is told to drop but
 * occasionally keeps ("talking through my, uh, headset" → "talking through my
 * headset"), with the commas they brought. Only the text around a filler is
 * touched: indented lists, code and paths elsewhere stay as they are. Repeated
 * phrases are left too: telling a stutter from intended repetition takes the
 * model. `languages` are the codes the user speaks, when known.
 */
export function stripFillerWords(text, { languages = [] } = {}) {
  if (typeof text !== "string" || !text) return text;
  const patterns = umIsAFiller(text, languages) ? FILLERS : FILLERS_WITHOUT_UM;
  if (!patterns.any.test(text)) return text;
  const stripped = text
    .replace(patterns.wholeSentence, "")
    .replace(patterns.betweenCommas, (match, offset, whole) => {
      const next = whole[offset + match.length];
      return next === undefined || next === "\n" ? "" : " ";
    })
    .replace(patterns.openingSentence, (_, before, next) => before + (next?.toUpperCase() ?? ""))
    .replace(patterns.beforeEnd, "")
    .replace(patterns.inside, "")
    .trim();
  // A dictation that was nothing but fillers ("Uh.") leaves only punctuation.
  return /^[\s\p{P}]*$/u.test(stripped) ? "" : stripped;
}

const CJK_CHARACTER = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;

/**
 * Whether the text is longer than anyone could have said in the recording: the
 * model answered or drafted instead of transcribing. Chinese and Japanese are
 * counted by character, since they put no spaces between words.
 */
export function isImplausiblyLong(text, durationSeconds) {
  if (!text || !(durationSeconds > 0)) return false;
  const characters = (text.match(CJK_CHARACTER) || []).length;
  const words = text.replace(CJK_CHARACTER, " ").match(/[^\s\p{P}]+/gu)?.length ?? 0;
  return words / (durationSeconds * 6 + 30) + characters / (durationSeconds * 10 + 50) > 1;
}

function joinLabels(labels) {
  if (labels.length <= 2) return labels.join(" and ");
  return `${labels.slice(0, -1).join(", ")}, and ${labels[labels.length - 1]}`;
}

/**
 * The transcription settings dictation runs on. Unchanged unless Ultrafast is
 * on; then the dictation transcription selection becomes the Ultrafast preview
 * model on the user's own key (or Gemini's batch model with the preview off).
 * Meeting and upload transcription read their own keys and never see this.
 */
export function withUltrafastTranscription(settings) {
  if (!settings?.geminiUltrafastEnabled) return settings;
  const preview = parseUltrafastPreview(
    settings.geminiUltrafastPreview ?? ULTRAFAST_PREVIEW_DEFAULT
  );
  const { provider, model } = preview ?? ULTRAFAST_BATCH_FALLBACK;
  const languages = parseUltrafastLanguages(settings.geminiUltrafastLanguages);
  const languageSettings = {};
  if (languages.length) {
    languageSettings.ultrafastLanguageHints = languages;
    // One language pins transcription to it. Several leave detection on, since
    // pinning any one would mangle the others; the script choice still applies.
    languageSettings.preferredLanguage = languages.length === 1 ? languages[0] : "auto";
    const simplified = languages.includes("zh-CN");
    if (languages.length > 1 && simplified !== languages.includes("zh-TW")) {
      languageSettings.chineseScriptPreference = simplified ? "simplified" : "traditional";
    }
  }
  return {
    ...settings,
    ...languageSettings,
    useLocalWhisper: false,
    transcriptionMode: "providers",
    cloudTranscriptionMode: "byok",
    cloudTranscriptionProvider: provider,
    cloudTranscriptionModel: model,
    // A custom endpoint belongs to the Standard setup, never to these providers.
    cloudTranscriptionBaseUrl: "",
  };
}

/**
 * The settings for transcribing a finished Ultrafast recording. A live preview
 * from a provider that only streams (Deepgram, AssemblyAI) can't, so Gemini's
 * batch model does it, on the key Ultrafast already uses. Takes settings that
 * went through withUltrafastTranscription.
 */
export function withUltrafastBatchProvider(settings) {
  if (!settings?.geminiUltrafastEnabled) return settings;
  if (!STREAMING_ONLY_PROVIDERS.has(settings.cloudTranscriptionProvider)) return settings;
  return {
    ...settings,
    cloudTranscriptionProvider: ULTRAFAST_BATCH_FALLBACK.provider,
    cloudTranscriptionModel: ULTRAFAST_BATCH_FALLBACK.model,
  };
}
