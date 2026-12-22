import { getRegistryData } from "../../models/registryData.js";
import { getModelFamilyConstraints } from "./modelFamilyConstraints";
import { matchesHost } from "../../utils/urlUtils";

/**
 * Per-provider dialects for turning a model's thinking off. Model-family
 * constraints (which reasoning_effort values a family accepts) come from
 * modelFamilyConstraints; this module only knows how each provider wants the
 * suppression expressed. Kept free of heavier runtime imports so the dialect
 * table stays unit-testable on its own.
 */
export interface EndpointDialect {
  key: "mistral" | "deepseek" | "cerebras";
  tokenParam: "max_tokens" | "max_completion_tokens";
  supportsTemperature: boolean;
}

/** Custom endpoints that need their own request shape, recognised by host. */
export function detectEndpointDialect(baseUrl: string | null | undefined): EndpointDialect | null {
  if (matchesHost(baseUrl, "mistral.ai")) {
    return { key: "mistral", tokenParam: "max_tokens", supportsTemperature: true };
  }
  if (matchesHost(baseUrl, "deepseek.com")) {
    return { key: "deepseek", tokenParam: "max_tokens", supportsTemperature: true };
  }
  if (matchesHost(baseUrl, "cerebras.ai")) {
    return { key: "cerebras", tokenParam: "max_tokens", supportsTemperature: true };
  }

  return null;
}

// The floor a catalog entry declares for itself, for Gemini's native thinking config. It
// lets a model added through the registry work without an app release.
export function geminiCatalogThinkingFloor(
  model: string
):
  | { thinkingLevel: "minimal" | "low"; includeThoughts: false }
  | { thinkingBudget: number; includeThoughts: false }
  | undefined {
  const floor = getRegistryData()
    .cloudProviders.find((provider) => provider.id === "gemini")
    ?.models.find((entry) => entry.id === model)?.thinkingFloor;
  if (!floor) return undefined;
  return "level" in floor
    ? { thinkingLevel: floor.level, includeThoughts: false }
    : { thinkingBudget: floor.budget, includeThoughts: false };
}

type GeminiThinkingFloor = NonNullable<ReturnType<typeof geminiCatalogThinkingFloor>>;

// Thinking controls differ by model: Pro, 3.8 Flash and 4 Argon cannot use
// minimal, and 2.5 uses budgets. The table covers models published before the
// catalog's thinkingFloor existed.
const GEMINI_THINKING_FLOORS: Record<string, GeminiThinkingFloor> = {
  "gemini-3.6-flash": { thinkingLevel: "minimal", includeThoughts: false },
  "gemini-3.8-flash": { thinkingLevel: "low", includeThoughts: false },
  "gemini-4-argon": { thinkingLevel: "low", includeThoughts: false },
  "gemini-3.5-flash": { thinkingLevel: "minimal", includeThoughts: false },
  "gemini-3.5-flash-lite": { thinkingLevel: "minimal", includeThoughts: false },
  "gemini-3.1-flash-lite": { thinkingLevel: "minimal", includeThoughts: false },
  "gemini-3-flash-preview": { thinkingLevel: "minimal", includeThoughts: false },
  "gemini-3.1-pro-preview": { thinkingLevel: "low", includeThoughts: false },
  "gemini-2.5-flash": { thinkingBudget: 0, includeThoughts: false },
  "gemini-2.5-flash-lite": { thinkingBudget: 0, includeThoughts: false },
  "gemini-2.5-pro": { thinkingBudget: 128, includeThoughts: false },
};

/** The least thinking a known Gemini model accepts, for the native thinking config. */
export function geminiThinkingFloor(model: string): GeminiThinkingFloor | undefined {
  return geminiCatalogThinkingFloor(model) ?? GEMINI_THINKING_FLOORS[model];
}

/**
 * The same, with a guess for a model neither the catalog nor the table knows
 * (Ultrafast offers whatever Google lists for the key).
 */
export function guessGeminiThinkingFloor(model: string): GeminiThinkingFloor | undefined {
  const known = geminiThinkingFloor(model);
  if (known) return known;
  if (/^gemini-2\.5-/.test(model)) {
    return { thinkingBudget: /^gemini-2\.5-pro/.test(model) ? 128 : 0, includeThoughts: false };
  }
  if (!/^gemini-([3-9]|\d\d)/.test(model)) return undefined;
  const needsLow =
    getModelFamilyConstraints(model)?.family === "gemini-no-minimal" || /-pro\b/.test(model);
  return { thinkingLevel: needsLow ? "low" : "minimal", includeThoughts: false };
}

export function suppressThinking(
  requestBody: Record<string, unknown>,
  providerKey: string,
  model: string
): void {
  const family = getModelFamilyConstraints(model);

  if (providerKey === "gemini") {
    const floor = geminiCatalogThinkingFloor(model);
    // This dialect has no budget field. "low" is its smallest effort that a model with a
    // budget floor accepts.
    requestBody.reasoning_effort = floor
      ? "thinkingLevel" in floor
        ? floor.thinkingLevel
        : "low"
      : (family?.reasoningEffort?.suppressValue ?? "minimal");
    return;
  }

  // OpenRouter forwards unknown params to upstream backends, which may reject
  // them — use its native reasoning control instead.
  if (providerKey === "openrouter") {
    requestBody.reasoning = { enabled: false };
    return;
  }

  // Groq and Cerebras reject unknown fields outright (Cerebras 400s on
  // chat_template_kwargs, #831) and take a per-family reasoning_effort enum,
  // so send nothing unless the family is known.
  if (providerKey === "groq" || providerKey === "cerebras") {
    if (family?.reasoningEffort) {
      requestBody.reasoning_effort = family.reasoningEffort.suppressValue;
    }
    return;
  }

  // DeepSeek's API rejects reasoning_effort "none" (its enum has no off value,
  // #1260); thinking: {type} is its native switch. Family facts don't apply —
  // deepseek models on other hosts (e.g. Tinfoil) accept the generic shape.
  if (providerKey === "deepseek") {
    requestBody.thinking = { type: "disabled" };
    return;
  }

  // Mistral rejects unknown fields with a 422; reasoning_effort is its native switch.
  if (providerKey === "mistral") {
    if (family?.omitReasoningParams) return;
    requestBody.reasoning_effort = "none";
    return;
  }

  if (providerKey === "local") {
    requestBody.think = false;
  } else if (providerKey === "lan") {
    // `lan` always talks to an OpenAI-compat /v1 endpoint: the `reasoning` object
    // disables Ollama thinking; other backends drop it (flat reasoning_effort trips vLLM).
    // The effort value is the family's — gpt-oss has no off switch, so "none" would
    // contradict the "low" cleanup pin the same body carries.
    requestBody.reasoning = { effort: family?.reasoningEffort?.suppressValue ?? "none" };
  } else {
    requestBody.reasoning_effort = family?.reasoningEffort?.suppressValue ?? "none";
  }
  requestBody.chat_template_kwargs = { enable_thinking: false };
}
