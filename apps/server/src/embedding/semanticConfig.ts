import type { OpenAiEmbeddingOptions } from "./openAiEmbeddingProvider";
import type { EmbeddingWorkerOptions } from "./embeddingWorker";

export interface EmbeddingConfig {
  /** A provider is configured and the server-wide switch is on. */
  enabled: boolean;
  provider?: OpenAiEmbeddingOptions;
  worker: EmbeddingWorkerOptions;
  minSimilarity?: number;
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
 * Embedding settings from the environment (GPTWEB-18 §2). `GPTDBA_SEMANTIC_SEARCH=on|off` is the server-wide switch
 * (default on when `OPENAI_API_KEY` is set); off, or no key, means no provider, no worker, no vector backend.
 * Error messages name variables, never values.
 */
export function loadEmbeddingConfig(env: NodeJS.ProcessEnv): EmbeddingConfig {
  const switchValue = (env.GPTDBA_SEMANTIC_SEARCH ?? "").trim().toLowerCase();
  if (switchValue !== "" && switchValue !== "on" && switchValue !== "off") {
    throw new Error("GPTDBA_SEMANTIC_SEARCH must be on or off");
  }
  const batch = positive(env, "GPTDBA_EMBEDDING_BATCH", 64);
  const worker: EmbeddingWorkerOptions = {
    concurrency: positive(env, "GPTDBA_EMBEDDING_CONCURRENCY", 1),
    batchSize: batch,
    sweepIntervalMs: positive(env, "GPTDBA_EMBEDDING_SWEEP_MS", 5 * 60_000),
  };
  const similarityRaw = env.GPTDBA_SEMANTIC_MIN_SIMILARITY;
  let minSimilarity: number | undefined;
  if (similarityRaw !== undefined && similarityRaw !== "") {
    minSimilarity = Number(similarityRaw);
    if (!Number.isFinite(minSimilarity) || minSimilarity < 0 || minSimilarity > 1) {
      throw new Error("GPTDBA_SEMANTIC_MIN_SIMILARITY must be a number between 0 and 1");
    }
  }
  const apiKey = env.OPENAI_API_KEY;
  const model = env.GPTDBA_EMBEDDING_MODEL || "text-embedding-3-small";
  const dimension = positive(env, "GPTDBA_EMBEDDING_DIMENSION", 1536);
  if (!apiKey || switchValue === "off") {
    return { enabled: false, worker, ...(minSimilarity === undefined ? {} : { minSimilarity }) };
  }
  return {
    enabled: true,
    provider: { apiKey, model, dimension, baseUrl: env.OPENAI_BASE_URL || "https://api.openai.com/v1", maxBatch: batch },
    worker,
    ...(minSimilarity === undefined ? {} : { minSimilarity }),
  };
}
