import type { ClassificationStage } from "@gptdba/core";
import type { OpenAiClassificationOptions } from "./openAiClassificationProvider";
import type { ClassificationWorkerOptions } from "./classificationWorker";

export interface ClassificationConfig {
  /** A provider is configured and the server-wide switch is on. */
  enabled: boolean;
  provider?: OpenAiClassificationOptions;
  /** `GPTDBA_AI_MAX_STAGE`: no connection can be allowed a higher stage than this. */
  serverMaxStage: ClassificationStage;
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
  const worker: ClassificationWorkerOptions = {
    concurrency: positive(env, "GPTDBA_CLASSIFICATION_CONCURRENCY", 1),
    sweepIntervalMs: positive(env, "GPTDBA_CLASSIFICATION_SWEEP_MS", 5 * 60_000),
  };
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey || switchValue === "off") {
    return { enabled: false, serverMaxStage, worker };
  }
  return {
    enabled: true,
    provider: { apiKey, model: env.GPTDBA_CLASSIFICATION_MODEL || "gpt-5-mini", baseUrl: env.OPENAI_BASE_URL || "https://api.openai.com/v1" },
    serverMaxStage,
    worker,
  };
}
