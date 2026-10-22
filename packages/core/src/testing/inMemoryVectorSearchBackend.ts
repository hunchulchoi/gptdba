import { createHash } from "node:crypto";
import { embeddingInput } from "../domain/embeddingInput";
import { InvalidArgumentError, OperationCancelledError, OperationContext, UnsupportedCapabilityError } from "../errors";
import { EmbeddingProvider, embeddingModelId } from "../ports/embeddingProvider";
import { ScopedSearchQuery, SearchBackend, SearchBackendCapabilities, SearchDocument, SearchDocumentRef, SearchHit, SearchPage } from "../ports/searchBackend";

export interface InMemoryVectorSearchBackendOptions {
  /** Cosine similarity below this is not returned (default 0.3). */
  minSimilarity?: number;
}

interface StoredVector {
  hash: string;
  vector: number[];
}

function fingerprint(doc: SearchDocument): string {
  return createHash("sha256").update(JSON.stringify([doc.objectKind, doc.schemaId, doc.name, doc.text, doc.columns ?? [], doc.tags ?? []])).digest("hex");
}

const cosine = (a: number[], b: number[]): number => {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
};

/**
 * Reference semantic backend. `index` registers documents; their vectors are created by `sync()` (the embedding
 * pipeline's job in production) and a vector only counts while its hash matches the document and its model is the
 * active provider's — the same freshness rules the PostgreSQL backend applies in its candidate WHERE.
 */
export class InMemoryVectorSearchBackend implements SearchBackend {
  readonly id = "memory-vector";
  readonly capabilities: SearchBackendCapabilities = { modes: ["semantic"] };
  private readonly docs = new Map<string, SearchDocument>();
  private readonly vectors = new Map<string, StoredVector>();
  private readonly minSimilarity: number;

  constructor(
    private readonly provider: EmbeddingProvider,
    options: InMemoryVectorSearchBackendOptions = {},
  ) {
    this.minSimilarity = options.minSimilarity ?? 0.3;
  }

  async index(docs: SearchDocument[]): Promise<void> {
    for (const doc of docs) {
      this.docs.set(`${doc.connectionId}\u0000${doc.objectId}`, { ...doc });
    }
  }

  async remove(refs: SearchDocumentRef[]): Promise<void> {
    for (const ref of refs) {
      const key = `${ref.connectionId}\u0000${ref.objectId}`;
      this.docs.delete(key);
      for (const vectorKey of [...this.vectors.keys()]) {
        if (vectorKey.endsWith(`\u0001${key}`)) {
          this.vectors.delete(vectorKey);
        }
      }
    }
  }

  /** Embeds every document that has no fresh vector for the active model. */
  async sync(): Promise<void> {
    const model = embeddingModelId(this.provider);
    const todo = [...this.docs.entries()].filter(([key, doc]) => this.vectors.get(`${model}\u0001${key}`)?.hash !== fingerprint(doc));
    for (let i = 0; i < todo.length; i += this.provider.maxBatch) {
      const batch = todo.slice(i, i + this.provider.maxBatch);
      const vectors = await this.provider.embed(batch.map(([, doc]) => embeddingInput(doc)));
      batch.forEach(([key, doc], at) => this.vectors.set(`${model}\u0001${key}`, { hash: fingerprint(doc), vector: vectors[at] }));
    }
  }

  /** Stores vectors under another model id, like the leftovers of a model switch. */
  async seedVectors(modelId: string, docs: SearchDocument[], vectorFor: (doc: SearchDocument) => number[]): Promise<void> {
    for (const doc of docs) {
      this.vectors.set(`${modelId}\u0001${doc.connectionId}\u0000${doc.objectId}`, { hash: fingerprint(doc), vector: vectorFor(doc) });
    }
  }

  async search(query: ScopedSearchQuery, ctx?: OperationContext): Promise<SearchPage> {
    if (ctx?.signal?.aborted) {
      throw new OperationCancelledError("search");
    }
    for (const mode of query.modes) {
      if (!this.capabilities.modes.includes(mode)) {
        throw new UnsupportedCapabilityError(this.id, `${mode} search`);
      }
    }
    if (!Number.isInteger(query.limit) || query.limit < 1) {
      throw new InvalidArgumentError("limit must be a positive integer");
    }
    const offset = parseCursor(query.cursor);
    const text = query.text.trim();
    if (!text) {
      throw new InvalidArgumentError("Search text must not be empty");
    }
    const connections = new Set(query.scope.connectionIds);
    if (connections.size === 0) {
      return { hits: [] };
    }
    const schemas = query.scope.schemaIds && new Set(query.scope.schemaIds);
    const kinds = query.scope.kinds && new Set(query.scope.kinds);
    const model = embeddingModelId(this.provider);
    const [queryVector] = await this.provider.embed([text], ctx);

    const hits: SearchHit[] = [];
    for (const [key, doc] of this.docs) {
      if (!connections.has(doc.connectionId) || (schemas && !schemas.has(doc.schemaId)) || (kinds && !kinds.has(doc.objectKind))) {
        continue;
      }
      const stored = this.vectors.get(`${model}\u0001${key}`);
      if (!stored || stored.hash !== fingerprint(doc)) {
        continue;
      }
      const similarity = cosine(queryVector, stored.vector);
      if (similarity >= this.minSimilarity) {
        hits.push({
          connectionId: doc.connectionId,
          collectionId: doc.collectionId,
          objectId: doc.objectId,
          objectKind: doc.objectKind,
          score: similarity,
          reasons: [{ mode: "semantic", detail: `의미가 비슷함 (${similarity.toFixed(2)})` }],
        });
      }
    }
    hits.sort((a, b) => b.score - a.score || a.connectionId.localeCompare(b.connectionId) || a.objectId.localeCompare(b.objectId));
    const end = offset + query.limit;
    return { hits: hits.slice(offset, end), ...(end < hits.length ? { nextCursor: `o:${end}` } : {}) };
  }
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }
  const match = /^o:(\d+)$/.exec(cursor);
  if (!match) {
    throw new InvalidArgumentError("Invalid cursor");
  }
  return Number(match[1]);
}
