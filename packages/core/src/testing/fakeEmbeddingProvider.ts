import { OperationCancelledError } from "../errors";
import { EmbedContext, EmbeddingProvider } from "../ports/embeddingProvider";

export interface FakeEmbeddingProviderOptions {
  id?: string;
  model?: string;
  dimension?: number;
  maxBatch?: number;
  destination?: string;
  /** token -> concept token: synonyms land on the same axis (e.g. `{ 매출: "sales", revenue: "sales" }`). */
  concepts?: Record<string, string>;
}

/**
 * Deterministic bag-of-words embedder for tests: every distinct (concept-mapped, lower-cased) word gets its own axis, so
 * texts sharing words have a positive cosine and texts sharing none have exactly 0. No network, no randomness.
 * `calls` records every `embed` input (to assert what was, and was not, sent); setting `failure` makes `embed` reject.
 */
export class FakeEmbeddingProvider implements EmbeddingProvider {
  readonly id: string;
  readonly model: string;
  readonly dimension: number;
  readonly maxBatch: number;
  readonly destination?: string;
  readonly calls: string[][] = [];
  failure?: Error;
  private readonly axes = new Map<string, number>();
  private readonly concepts: Map<string, string>;

  constructor(options: FakeEmbeddingProviderOptions = {}) {
    this.id = options.id ?? "fake";
    this.model = options.model ?? "bag-of-words";
    this.dimension = options.dimension ?? 256;
    this.maxBatch = options.maxBatch ?? 64;
    if (options.destination !== undefined) {
      this.destination = options.destination;
    }
    this.concepts = new Map(Object.entries(options.concepts ?? {}).map(([from, to]) => [from.toLowerCase(), to.toLowerCase()]));
  }

  async embed(texts: string[], ctx?: EmbedContext): Promise<number[][]> {
    if (ctx?.signal?.aborted) {
      throw new OperationCancelledError("embedding");
    }
    await ctx?.beforeAttempt?.();
    this.calls.push([...texts]);
    if (this.failure) {
      throw this.failure;
    }
    return texts.map((text) => this.vector(text));
  }

  /** Total number of texts handed to `embed`. */
  get sentCount(): number {
    return this.calls.reduce((sum, batch) => sum + batch.length, 0);
  }

  private vector(text: string): number[] {
    const vector = new Array<number>(this.dimension).fill(0);
    for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
      const token = this.concepts.get(raw) ?? raw;
      let axis = this.axes.get(token);
      if (axis === undefined) {
        axis = this.axes.size;
        if (axis >= this.dimension) {
          throw new Error("FakeEmbeddingProvider vocabulary exceeds its dimension; raise `dimension`");
        }
        this.axes.set(token, axis);
      }
      vector[axis] += 1;
    }
    const norm = Math.hypot(...vector);
    if (norm === 0) {
      vector[0] = 1;
      return vector;
    }
    return vector.map((value) => value / norm);
  }
}
