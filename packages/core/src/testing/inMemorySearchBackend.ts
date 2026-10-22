import { InvalidArgumentError, OperationCancelledError, OperationContext, UnsupportedCapabilityError } from "../errors";
import {
  ScopedSearchQuery,
  SearchBackend,
  SearchBackendCapabilities,
  SearchDocument,
  SearchDocumentRef,
  SearchHit,
  SearchMode,
  SearchPage,
  SearchReason,
} from "../ports/searchBackend";

const EXACT_SCORE = 1000;

/** Reference lexical backend: exact (case-insensitive name/column equality) and partial (term containment). */
export class InMemorySearchBackend implements SearchBackend {
  readonly id: string;
  readonly capabilities: SearchBackendCapabilities = { modes: ["exact", "partial"] };
  private readonly docs = new Map<string, SearchDocument>();

  constructor(id = "memory") {
    this.id = id;
  }

  async index(docs: SearchDocument[], ctx?: OperationContext): Promise<void> {
    throwIfCancelled(ctx);
    for (const doc of docs) {
      this.docs.set(key(doc), { ...doc });
    }
  }

  async remove(refs: SearchDocumentRef[], ctx?: OperationContext): Promise<void> {
    throwIfCancelled(ctx);
    for (const ref of refs) {
      this.docs.delete(key(ref));
    }
  }

  async search(query: ScopedSearchQuery, ctx?: OperationContext): Promise<SearchPage> {
    throwIfCancelled(ctx);
    for (const mode of query.modes) {
      if (!this.capabilities.modes.includes(mode)) {
        throw new UnsupportedCapabilityError(this.id, `${mode} search`);
      }
    }
    if (!Number.isInteger(query.limit) || query.limit < 1) {
      throw new InvalidArgumentError("limit must be a positive integer");
    }
    const offset = parseCursor(query.cursor);
    const text = query.text.trim().toLowerCase();
    if (!text) {
      throw new InvalidArgumentError("Search text must not be empty");
    }

    // Scope first: documents outside the trusted scope are never scored, so they cannot leak through ranking.
    const connections = new Set(query.scope.connectionIds);
    const schemas = query.scope.schemaIds && new Set(query.scope.schemaIds);
    const kinds = query.scope.kinds && new Set(query.scope.kinds);
    const candidates = [...this.docs.values()].filter(
      (doc) =>
        connections.has(doc.connectionId) &&
        (!schemas || schemas.has(doc.schemaId)) &&
        (!kinds || kinds.has(doc.objectKind)),
    );

    const hits = candidates
      .map((doc) => scoreDocument(doc, text, query.modes))
      .filter((hit): hit is SearchHit => hit !== undefined)
      .sort((a, b) => b.score - a.score || a.connectionId.localeCompare(b.connectionId) || a.objectId.localeCompare(b.objectId));

    const end = offset + query.limit;
    return { hits: hits.slice(offset, end), ...(end < hits.length ? { nextCursor: `o:${end}` } : {}) };
  }
}

function key(ref: SearchDocumentRef): string {
  return `${ref.connectionId}\u0000${ref.objectId}`;
}

function throwIfCancelled(ctx: OperationContext | undefined): void {
  if (ctx?.signal?.aborted) {
    throw new OperationCancelledError("search");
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

function scoreDocument(doc: SearchDocument, text: string, modes: SearchMode[]): SearchHit | undefined {
  const reasons: SearchReason[] = [];
  let score = 0;

  if (modes.includes("exact")) {
    if (doc.name.toLowerCase() === text) {
      reasons.push({ mode: "exact", detail: `name equals "${doc.name}"` });
      score = EXACT_SCORE;
    }
    const column = (doc.columns ?? []).find((candidate) => candidate.toLowerCase() === text);
    if (column !== undefined) {
      reasons.push({ mode: "exact", detail: `column equals "${column}"` });
      score = Math.max(score, EXACT_SCORE - 100);
    }
  }

  if (modes.includes("partial")) {
    const terms = text.split(/\s+/).filter(Boolean);
    let partial = 0;
    for (const term of terms) {
      const name = doc.name.toLowerCase();
      const column = (doc.columns ?? []).find((candidate) => candidate.toLowerCase().includes(term));
      const tag = (doc.tags ?? []).find((candidate) => candidate.toLowerCase().includes(term));
      if (name.includes(term)) {
        partial += 3;
        reasons.push({ mode: "partial", detail: `name contains "${term}"` });
      } else if (column !== undefined) {
        partial += 2;
        reasons.push({ mode: "partial", detail: `column "${column}" contains "${term}"` });
      } else if (tag !== undefined) {
        partial += 1;
        reasons.push({ mode: "partial", detail: `tag "${tag}" contains "${term}"` });
      } else if (doc.text.toLowerCase().includes(term)) {
        partial += 1;
        reasons.push({ mode: "partial", detail: `text contains "${term}"` });
      }
    }
    score = Math.max(score, partial);
  }

  return reasons.length === 0
    ? undefined
    : {
        connectionId: doc.connectionId,
        collectionId: doc.collectionId,
        objectId: doc.objectId,
        objectKind: doc.objectKind,
        score,
        reasons,
      };
}
