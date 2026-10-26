import {
  CLASSIFICATION_OUTPUT_JSON_SCHEMA,
  CLASSIFICATION_SYSTEM_PROMPT,
  ClassificationFailedError,
  ClassificationProvider,
  ClassificationRequest,
  ClassificationUsage,
  ClassificationOutput,
  EmbedContext,
  OperationCancelledError,
  canonicalJson,
  validateClassificationOutput,
  withOperationContext,
} from "@gptdba/core";
import { parseRetryAfter } from "../embedding/openAiEmbeddingProvider";

export interface OpenAiClassificationOptions {
  apiKey: string;
  /** Default `gpt-5-mini`. */
  model?: string;
  /** Default `https://api.openai.com/v1` (a proxy or a test server). */
  baseUrl?: string;
  /** Per-attempt deadline (default 60s: a reasoning model needs time). */
  timeoutMs?: number;
  /** Retries after the first attempt for 429/5xx/network/timeout (default 4). */
  maxRetries?: number;
  /** First backoff delay (default 1s), doubled per retry up to `maxDelayMs` (default 60s). */
  baseDelayMs?: number;
  maxDelayMs?: number;
  /** Injection points for tests. */
  fetch?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

interface ChatResponse {
  choices?: { finish_reason?: unknown; message?: { content?: unknown; refusal?: unknown } }[];
  usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; prompt_tokens_details?: { cached_tokens?: unknown } };
}

const count = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);

/**
 * ClassificationProvider on the OpenAI Chat Completions API (GPTWEB-33 §2) with a strict `json_schema` response format.
 * No `temperature` is sent (reasoning models reject it). Retries 429/5xx, network errors and timeouts with exponential
 * backoff (a `Retry-After` the provider sends wins, unless it exceeds `maxDelayMs`: then the failure is reported with
 * `retryAfterMs`). 401/403 are `AUTHENTICATION_FAILED` and never retried. An answer that fails the core validation is
 * `INVALID_OUTPUT` and not retried. Errors are `ClassificationFailedError`s with fixed text: the key, the prompt, the
 * provider's reply and the model output appear in no message, log or serialized form.
 */
export class OpenAiClassificationProvider implements ClassificationProvider {
  readonly id = "openai";
  readonly model: string;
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

  constructor(options: OpenAiClassificationOptions) {
    if (!options.apiKey) {
      throw new Error("OpenAiClassificationProvider needs an apiKey");
    }
    this.#apiKey = options.apiKey;
    this.model = options.model ?? "gpt-5-mini";
    const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.destination = new URL(baseUrl).host;
    this.#endpoint = `${baseUrl}/chat/completions`;
    this.#timeoutMs = options.timeoutMs ?? 60_000;
    this.#maxRetries = Math.max(0, options.maxRetries ?? 4);
    this.#baseDelayMs = options.baseDelayMs ?? 1000;
    this.#maxDelayMs = options.maxDelayMs ?? 60_000;
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? abortableSleep;
    this.#random = options.random ?? Math.random;
  }

  async classify(request: ClassificationRequest, ctx?: EmbedContext): Promise<{ output: ClassificationOutput; usage: ClassificationUsage }> {
    const body = JSON.stringify({
      model: this.model,
      messages: [
        { role: "system", content: CLASSIFICATION_SYSTEM_PROMPT },
        { role: "user", content: canonicalJson({ stage: request.stage, vocabulary: request.vocabulary, object: request.object }) },
      ],
      response_format: { type: "json_schema", json_schema: { name: "classification", strict: true, schema: CLASSIFICATION_OUTPUT_JSON_SCHEMA } },
      ...(request.maxOutputTokens !== undefined && request.maxOutputTokens > 0 ? { max_completion_tokens: request.maxOutputTokens } : {}),
    });
    return withOperationContext(ctx, (signal) => this.withRetries(body, signal, ctx?.beforeAttempt), "classification");
  }

  private async withRetries(body: string, signal: AbortSignal, beforeAttempt: (() => Promise<void>) | undefined) {
    for (let attempt = 0; ; attempt += 1) {
      await beforeAttempt?.(); // outside the try: a refusal is final, never retried
      try {
        return await this.attempt(body, signal);
      } catch (error) {
        if (!(error instanceof ClassificationFailedError) || !error.retryable || attempt >= this.#maxRetries) {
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

  private async attempt(body: string, caller: AbortSignal): Promise<{ output: ClassificationOutput; usage: ClassificationUsage }> {
    if (caller.aborted) {
      throw new OperationCancelledError("classification");
    }
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal = AbortSignal.any([caller, timeout]);
    let response: Response;
    try {
      response = await this.#fetch(this.#endpoint, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${this.#apiKey}` }, body, signal });
    } catch {
      throw this.interrupted(caller, timeout) ?? new ClassificationFailedError("UNAVAILABLE");
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new ClassificationFailedError("AUTHENTICATION_FAILED");
    }
    if (response.status === 429) {
      await response.body?.cancel().catch(() => undefined);
      const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
      throw new ClassificationFailedError("RATE_LIMITED", retryAfterMs === undefined ? {} : { retryAfterMs });
    }
    if (response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      throw new ClassificationFailedError("UNAVAILABLE");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new ClassificationFailedError("INVALID_REQUEST");
    }
    let payload: ChatResponse;
    try {
      payload = (await response.json()) as ChatResponse;
    } catch {
      throw this.interrupted(caller, timeout) ?? new ClassificationFailedError("BAD_RESPONSE");
    }
    return this.resultOf(payload);
  }

  private interrupted(caller: AbortSignal, timeout: AbortSignal): Error | undefined {
    if (caller.aborted) {
      return new OperationCancelledError("classification");
    }
    return timeout.aborted ? new ClassificationFailedError("TIMEOUT") : undefined;
  }

  private resultOf(payload: ChatResponse): { output: ClassificationOutput; usage: ClassificationUsage } {
    // Billed even when the answer is rejected below: the usage travels with the error so budgets and the ledger can charge it.
    const usage: ClassificationUsage = {
      inputTokens: count(payload?.usage?.prompt_tokens),
      outputTokens: count(payload?.usage?.completion_tokens),
      cachedInputTokens: count(payload?.usage?.prompt_tokens_details?.cached_tokens),
    };
    const billed = usage.inputTokens + usage.outputTokens > 0 ? { usage } : {};
    const choice = payload?.choices?.[0];
    const message = choice?.message;
    if (typeof message !== "object" || message === null) {
      throw new ClassificationFailedError("BAD_RESPONSE", billed);
    }
    if (typeof message.refusal === "string" && message.refusal !== "") {
      throw new ClassificationFailedError("INVALID_OUTPUT", billed);
    }
    if (typeof message.content !== "string" || choice?.finish_reason === "length") {
      throw new ClassificationFailedError(typeof message.content === "string" ? "INVALID_OUTPUT" : "BAD_RESPONSE", billed);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(message.content);
    } catch {
      throw new ClassificationFailedError("INVALID_OUTPUT", billed);
    }
    const checked = validateClassificationOutput(parsed);
    if (!checked.ok) {
      throw new ClassificationFailedError("INVALID_OUTPUT", billed);
    }
    return { output: checked.output, usage };
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new OperationCancelledError("classification"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new OperationCancelledError("classification"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
