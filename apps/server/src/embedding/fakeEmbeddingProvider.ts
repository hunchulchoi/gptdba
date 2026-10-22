import type { EmbedContext, EmbeddingProvider } from "@gptdba/core";

/**
 * Deterministic, network-free embedding provider for the browser E2E suite (GPTWEB-12). Test-only: it is selected
 * with `GPTDBA_EMBEDDING_PROVIDER=fake` and refused when NODE_ENV=production. Same idea as core's FakeEmbeddingProvider
 * (bag of words, one axis per distinct concept token), duplicated here because the core testing barrel pulls in vitest.
 */
class FakeServerEmbeddingProvider implements EmbeddingProvider {
  readonly id = "fake";
  readonly model = "bag-of-words";
  readonly maxBatch = 64;
  private readonly axes = new Map<string, number>();

  constructor(
    readonly dimension: number,
    private readonly concepts: Map<string, string>,
  ) {}

  async embed(texts: string[], ctx?: EmbedContext): Promise<number[][]> {
    await ctx?.beforeAttempt?.();
    return texts.map((text) => this.vector(text));
  }

  private vector(text: string): number[] {
    const vector = new Array<number>(this.dimension).fill(0);
    for (const raw of text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)) {
      const token = this.concepts.get(raw) ?? raw;
      let axis = this.axes.get(token);
      if (axis === undefined) {
        axis = this.axes.size;
        if (axis >= this.dimension) {
          // Beyond the vocabulary: fold onto an existing axis instead of failing the whole batch.
          axis = axis % this.dimension;
        }
        this.axes.set(token, axis);
      }
      vector[axis] = (vector[axis] ?? 0) + 1;
    }
    const norm = Math.hypot(...vector);
    if (norm === 0) {
      vector[0] = 1;
      return vector;
    }
    return vector.map((value) => value / norm);
  }
}

/** The fake provider when `GPTDBA_EMBEDDING_PROVIDER=fake`; undefined when unset. Never allowed in production. */
export function fakeEmbeddingFromEnv(env: NodeJS.ProcessEnv): EmbeddingProvider | undefined {
  const choice = (env.GPTDBA_EMBEDDING_PROVIDER ?? "").trim().toLowerCase();
  if (choice === "") {
    return undefined;
  }
  if (choice !== "fake") {
    throw new Error("GPTDBA_EMBEDDING_PROVIDER must be fake (test-only) or unset");
  }
  if (env.NODE_ENV === "production") {
    throw new Error("GPTDBA_EMBEDDING_PROVIDER=fake is not allowed in production");
  }
  const dimensionRaw = env.GPTDBA_EMBEDDING_DIMENSION;
  const dimension = dimensionRaw ? Number(dimensionRaw) : 256;
  if (!Number.isInteger(dimension) || dimension < 1) {
    throw new Error("GPTDBA_EMBEDDING_DIMENSION must be a positive integer");
  }
  let concepts = new Map<string, string>();
  if (env.GPTDBA_FAKE_EMBEDDING_CONCEPTS) {
    try {
      const parsed = JSON.parse(env.GPTDBA_FAKE_EMBEDDING_CONCEPTS) as Record<string, unknown>;
      concepts = new Map(Object.entries(parsed).map(([from, to]) => [from.toLowerCase(), String(to).toLowerCase()]));
    } catch {
      throw new Error("GPTDBA_FAKE_EMBEDDING_CONCEPTS must be a JSON object of word to concept");
    }
  }
  return new FakeServerEmbeddingProvider(dimension, concepts);
}
