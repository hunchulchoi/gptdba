import type { ClassificationBudgetLimits, ClassificationPricing, ClassificationStage } from "@gptdba/core";
import type { OpenAiClassificationOptions } from "./openAiClassificationProvider";
import type { ClassificationWorkerOptions } from "./classificationWorker";

export interface ClassificationConfig {
  /** A provider is configured and the server-wide switch is on. */
  enabled: boolean;
  provider?: OpenAiClassificationOptions;
  /** `GPTDBA_AI_MAX_STAGE`: no connection can be allowed a higher stage than this. */
  serverMaxStage: ClassificationStage;
  /** GPTWEB-34 token limits (a missing key = unlimited). */
  limits: ClassificationBudgetLimits;
  /** Provider requests per minute across the process; 0 = unlimited. */
  maxRequestsPerMinute: number;
  /** Unit prices, when both the input and the output price are configured. */
  pricing?: ClassificationPricing;
  worker: ClassificationWorkerOptions;
}

function positive(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

/** Like `positive`, but 0 is allowed and means "no limit". */
function limit(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer (0 = no limit)`);
  }
  return value;
}

function price(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw === "") {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative number`);
  }
  return value;
}

/**
 * AI classification settings from the environment (GPTWEB-33 §1). `GPTDBA_AI_CLASSIFICATION=on|off` is the server-wide
 * switch (default on when `OPENAI_API_KEY` is set); off, or no key, means no provider and no worker, so nothing is sent.
 * It is independent of the semantic search switch. Error messages name variables, never values.
 */
export function loadClassificationConfig(env: NodeJS.ProcessEnv): ClassificationConfig {
  const switchValue = (env.GPTDBA_AI_CLASSIFICATION ?? "").trim().toLowerCase();
  if (switchValue !== "" && switchValue !== "on" && switchValue !== "off") {
    throw new Error("GPTDBA_AI_CLASSIFICATION must be on or off");
  }
  const maxStageRaw = env.GPTDBA_AI_MAX_STAGE;
  let serverMaxStage: ClassificationStage = 3;
  if (maxStageRaw !== undefined && maxStageRaw !== "") {
    if (maxStageRaw !== "1" && maxStageRaw !== "2" && maxStageRaw !== "3") {
      throw new Error("GPTDBA_AI_MAX_STAGE must be 1, 2 or 3");
    }
    serverMaxStage = Number(maxStageRaw) as ClassificationStage;
  }
  // GPTWEB-34: 0 switches a limit off; the object cap and the request rate have safe defaults, the budgets are opt-in.
  const limits: ClassificationBudgetLimits = {};
  const set = (key: keyof ClassificationBudgetLimits, name: string, fallback = 0): void => {
    const value = limit(env, name, fallback);
    if (value > 0) {
      limits[key] = value;
    }
  };
  set("objectMaxInputTokens", "GPTDBA_AI_OBJECT_MAX_INPUT_TOKENS", 40_000);
  set("objectMaxOutputTokens", "GPTDBA_AI_OBJECT_MAX_OUTPUT_TOKENS");
  set("runMaxInputTokens", "GPTDBA_AI_RUN_MAX_INPUT_TOKENS");
  set("runMaxOutputTokens", "GPTDBA_AI_RUN_MAX_OUTPUT_TOKENS");
  set("runMaxEnrichments", "GPTDBA_AI_RUN_MAX_ENRICHMENTS");
  set("dailyMaxTokens", "GPTDBA_AI_DAILY_MAX_TOKENS");
  set("serverDailyMaxTokens", "GPTDBA_AI_SERVER_DAILY_MAX_TOKENS");
  const maxRequestsPerMinute = limit(env, "GPTDBA_AI_MAX_REQUESTS_PER_MINUTE", 60);
  const maxRetriesRaw = env.GPTDBA_AI_MAX_RETRIES;
  const maxRetries = maxRetriesRaw === undefined || maxRetriesRaw === "" ? undefined : limit(env, "GPTDBA_AI_MAX_RETRIES", 4);
  const inputPrice = price(env, "GPTDBA_AI_PRICE_INPUT_PER_1M");
  const outputPrice = price(env, "GPTDBA_AI_PRICE_OUTPUT_PER_1M");
  const cachedPrice = price(env, "GPTDBA_AI_PRICE_CACHED_INPUT_PER_1M");
  const currencyRaw = (env.GPTDBA_AI_PRICE_CURRENCY ?? "").trim();
  if (currencyRaw !== "" && !/^[A-Za-z]{3}$/.test(currencyRaw)) {
    throw new Error("GPTDBA_AI_PRICE_CURRENCY must be a 3-letter currency code");
  }
  const pricing: ClassificationPricing | undefined =
    inputPrice === undefined || outputPrice === undefined
      ? undefined
      : { currency: currencyRaw === "" ? "USD" : currencyRaw.toUpperCase(), inputPer1M: inputPrice, ...(cachedPrice === undefined ? {} : { cachedInputPer1M: cachedPrice }), outputPer1M: outputPrice };
  const worker: ClassificationWorkerOptions = {
    concurrency: positive(env, "GPTDBA_CLASSIFICATION_CONCURRENCY", 1),
    sweepIntervalMs: positive(env, "GPTDBA_CLASSIFICATION_SWEEP_MS", 5 * 60_000),
    limits,
    maxRequestsPerMinute,
    ...(pricing === undefined ? {} : { pricing }),
  };
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey || switchValue === "off") {
    return { enabled: false, serverMaxStage, limits, maxRequestsPerMinute, ...(pricing === undefined ? {} : { pricing }), worker };
  }
  return {
    enabled: true,
    provider: { apiKey, model: env.GPTDBA_CLASSIFICATION_MODEL || "gpt-5-mini", baseUrl: env.OPENAI_BASE_URL || "https://api.openai.com/v1", ...(maxRetries === undefined ? {} : { maxRetries }) },
    serverMaxStage,
    limits,
    maxRequestsPerMinute,
    ...(pricing === undefined ? {} : { pricing }),
    worker,
  };
}
