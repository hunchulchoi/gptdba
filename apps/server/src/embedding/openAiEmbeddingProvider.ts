import { EmbedContext, EmbeddingFailedError, EmbeddingProvider, OperationCancelledError, withOperationContext } from "@gptdba/core";

export interface OpenAiEmbeddingOptions {
  apiKey: string;
  /** Default `text-embedding-3-small`. */
  model?: string;
  /** Default 1536. Sent as `dimensions` to the text-embedding-3 models; every returned vector must have it. */
  dimension?: number;
  /** Default `https://api.openai.com/v1` (a proxy or a test server). */
  baseUrl?: string;
  /** Texts per request (default 64); larger inputs are split into several requests. */
  maxBatch?: number;
  /** Per-attempt deadline (default 30s). */
  timeoutMs?: number;
  /** Retries after the first attempt for 429/5xx/network/timeout (default 4). */
  maxRetries?: number;
  /** First backoff delay (default 500ms), doubled per retry up to `maxDelayMs` (default 30s). */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Injection points for tests. */
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

interface EmbeddingsResponse {
  data?: { index?: unknown; embedding?: unknown }[];
}

/**
 * EmbeddingProvider on the OpenAI embeddings API (GPTWEB-18 §2). Retries 429/5xx, network errors and timeouts with
 * exponential backoff (a `Retry-After` the provider sends wins, unless it exceeds `maxDelayMs`: then the failure is
 * reported with `retryAfterMs` and the caller's own backoff takes over). 401/403 are `AUTHENTICATION_FAILED` and
 * never retried. Errors are `EmbeddingFailedError`s with fixed text: the key, the provider's reply and the input
 * texts appear in no message, log or serialized form. The key lives in a private field.
 */
export class OpenAiEmbeddingProvider implements EmbeddingProvider {
  readonly id = "openai";
  readonly model: string;
  readonly dimension: number;
  readonly maxBatch: number;
  readonly destination: string;
  readonly #apiKey: string;
  readonly #endpoint: string;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #baseDelayMs: number;
  readonly #maxDelayMs: number;
  readonly #fetch: typeof fetch;
  readonly #sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly #random: () => number;

  constructor(options: OpenAiEmbeddingOptions) {
    if (!options.apiKey) {
      throw new Error("OpenAiEmbeddingProvider needs an apiKey");
    }
    this.#apiKey = options.apiKey;
    this.model = options.model ?? "text-embedding-3-small";
    this.dimension = options.dimension ?? 1536;
    this.maxBatch = Math.max(1, options.maxBatch ?? 64);
    const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.destination = new URL(baseUrl).host;
    this.#endpoint = `${baseUrl}/embeddings`;
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#maxRetries = Math.max(0, options.maxRetries ?? 4);
    this.#baseDelayMs = options.baseDelayMs ?? 500;
    this.#maxDelayMs = options.maxDelayMs ?? 30_000;
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? abortableSleep;
    this.#random = options.random ?? Math.random;
  }

  async embed(texts: string[], ctx?: EmbedContext): Promise<number[][]> {
    if (texts.length === 0) {
      return [];
    }
    return withOperationContext(
      ctx,
      async (signal) => {
        const vectors: number[][] = [];
        for (let i = 0; i < texts.length; i += this.maxBatch) {
          vectors.push(...(await this.withRetries(texts.slice(i, i + this.maxBatch), signal, ctx?.beforeAttempt)));
        }
        return vectors;
      },
      "embedding",
    );
  }

  private async withRetries(batch: string[], signal: AbortSignal, beforeAttempt: (() => Promise<void>) | undefined): Promise<number[][]> {
    for (let attempt = 0; ; attempt += 1) {
      await beforeAttempt?.(); // outside the try: a refusal is final, never retried
      try {
        return await this.attempt(batch, signal);
      } catch (error) {
        if (!(error instanceof EmbeddingFailedError) || !error.retryable || attempt >= this.#maxRetries) {
          throw error;
        }
        if (error.retryAfterMs !== undefined && error.retryAfterMs > this.#maxDelayMs) {
          throw error;
        }
        const backoff = Math.min(this.#maxDelayMs, this.#baseDelayMs * 2 ** attempt);
        await this.#sleep(error.retryAfterMs ?? backoff + Math.floor(this.#random() * backoff * 0.25), signal);
      }
    }
  }

  private async attempt(batch: string[], caller: AbortSignal): Promise<number[][]> {
    if (caller.aborted) {
      throw new OperationCancelledError("embedding");
    }
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = AbortSignal.any([caller, timeout]);
    let response: Response;
    try {
      response = await this.#fetch(this.#endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.#apiKey}` },
        body: JSON.stringify({
          model: this.model,
          input: batch,
          encoding_format: "float",
          ...(this.model.startsWith("text-embedding-3") ? { dimensions: this.dimension } : {}),
        }),
        signal,
      });
    } catch {
      throw this.interrupted(caller, timeout) ?? new EmbeddingFailedError("UNAVAILABLE");
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new EmbeddingFailedError("AUTHENTICATION_FAILED");
    }
    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
      throw new EmbeddingFailedError("RATE_LIMITED", retryAfterMs === undefined ? {} : { retryAfterMs });
    }
    if (response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      throw new EmbeddingFailedError("UNAVAILABLE");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new EmbeddingFailedError("INVALID_REQUEST");
    }
    let payload: EmbeddingsResponse;
    try {
      payload = (await response.json()) as EmbeddingsResponse;
    } catch {
      throw this.interrupted(caller, timeout) ?? new EmbeddingFailedError("BAD_RESPONSE");
    }
    return this.vectorsOf(payload, batch.length);
  }

  private interrupted(caller: AbortSignal, timeout: AbortSignal): Error | undefined {
    if (caller.aborted) {
      return new OperationCancelledError("embedding");
    }
    return timeout.aborted ? new EmbeddingFailedError("TIMEOUT") : undefined;
  }

  /** One finite vector of `dimension` numbers per input, ordered by the response's `index`. */
  private vectorsOf(payload: EmbeddingsResponse, expected: number): number[][] {
    const data = payload?.data;
    if (!Array.isArray(data) || data.length !== expected) {
      throw new EmbeddingFailedError("BAD_RESPONSE");
    }
    const vectors = new Array<number[]>(expected);
    for (const item of data) {
      const index = item?.index;
      const embedding = item?.embedding;
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= expected || vectors[index] !== undefined || !Array.isArray(embedding)) {
        throw new EmbeddingFailedError("BAD_RESPONSE");
      }
      if (embedding.length !== this.dimension) {
        // A model/dimension that disagrees with the configuration is a setup error, not a transient one.
        throw new EmbeddingFailedError("BAD_RESPONSE", { retryable: false });
      }
      if (!embedding.every((value) => typeof value === "number" && Number.isFinite(value))) {
        throw new EmbeddingFailedError("BAD_RESPONSE");
      }
      vectors[index] = embedding as number[];
    }
    return vectors;
  }
}

/** `Retry-After` as milliseconds: delta-seconds or an HTTP date; anything else is ignored. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (value === null || value.trim() === "") {
    return undefined;
  }
  if (/^\d+(\.\d+)?$/.test(value.trim())) {
    return Math.round(Number(value) * 1000);
  }
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new OperationCancelledError("embedding"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new OperationCancelledError("embedding"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
