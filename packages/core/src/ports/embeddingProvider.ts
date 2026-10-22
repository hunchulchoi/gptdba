import type { OperationContext } from "../errors";

/**
 * Context of an embedding call. `beforeAttempt` runs immediately before EVERY request to the provider (the first one and
 * each retry) and may throw to stop the call: it is how callers re-check, right before data leaves the server, that it
 * is still allowed to (e.g. the connection is still opted in). Whatever it throws propagates unchanged.
 */
export interface EmbedContext extends OperationContext {
  beforeAttempt?(): Promise<void>;
}

/**
 * Turns texts into vectors (GPTWEB-18). Implementations call an external service (OpenAI) or a local model; the core
 * package only declares the port. A provider has ONE model and ONE dimension: switching either means a new provider
 * (and a new model id in the vector store), never a mixed index.
 */
export interface EmbeddingProvider {
  /** Provider family, e.g. "openai". */
  readonly id: string;
  /** Model name as the provider knows it, e.g. "text-embedding-3-small". */
  readonly model: string;
  /** Length of every returned vector. */
  readonly dimension: number;
  /** Largest `texts` array one `embed` call accepts. */
  readonly maxBatch: number;
  /** Host the texts are sent to, for the opt-in notice (e.g. "api.openai.com"); absent for local models. */
  readonly destination?: string;
  /**
   * One vector per text, in order. Throws `EmbeddingFailedError` (retryable or not) on provider trouble and honours
   * `ctx.signal` / `ctx.timeoutMs`.
   */
  embed(texts: string[], ctx?: EmbedContext): Promise<number[][]>;
}

/** Stable id of a provider's model in the vector store, e.g. `openai:text-embedding-3-small@1536`. */
export function embeddingModelId(provider: Pick<EmbeddingProvider, "id" | "model" | "dimension">): string {
  return `${provider.id}:${provider.model}@${provider.dimension}`;
}
