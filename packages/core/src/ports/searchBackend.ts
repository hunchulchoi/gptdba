import { OperationContext } from "../errors";
import { SchemaObjectKind } from "../domain/types";

export type SearchMode = "exact" | "partial" | "semantic";

/** Fixed policy order: an exact hit outranks a partial one, which outranks a semantic one. */
export const SEARCH_MODE_PRIORITY: readonly SearchMode[] = ["exact", "partial", "semantic"];

export interface SearchBackendCapabilities {
  modes: SearchMode[];
}

export interface SearchDocument {
  connectionId: string;
  collectionId: string;
  objectId: string;
  objectKind: SchemaObjectKind;
  schemaId: string;
  name: string;
  /** Free text (comments, overlay notes) used for partial/semantic matching. */
  text: string;
  columns?: string[];
  tags?: string[];
}

/** Identifies an indexed document independent of collection version. */
export interface SearchDocumentRef {
  connectionId: string;
  objectId: string;
}

/**
 * Trusted values injected by the server from the authenticated user's permissions — never taken from request
 * input. Backends MUST apply them when generating candidates (before scoring/ranking/limit), and an empty
 * `connectionIds` matches nothing.
 */
export interface SearchScope {
  connectionIds: string[];
  schemaIds?: string[];
  kinds?: SchemaObjectKind[];
}

/** Named ScopedSearchQuery because the legacy domain `SearchQuery` is already exported from the package root. */
export interface ScopedSearchQuery {
  text: string;
  modes: SearchMode[];
  scope: SearchScope;
  /** Positive integer. */
  limit: number;
  cursor?: string;
}

export interface SearchReason {
  mode: SearchMode;
  /** Human-readable, e.g. `name equals "orders"`, `column "customer_id"`. */
  detail: string;
}

export interface SearchHit {
  connectionId: string;
  collectionId: string;
  objectId: string;
  objectKind: SchemaObjectKind;
  score: number;
  reasons: SearchReason[];
}

export interface SearchPage {
  hits: SearchHit[];
  nextCursor?: string;
}

/**
 * A search index. Upserts are keyed by (connectionId, objectId) so the newest collection replaces older documents.
 * Requesting a mode outside `capabilities.modes` throws UnsupportedCapabilityError. Results are ordered by score
 * descending, ties by (connectionId, objectId), and paged with an opaque cursor.
 */
export interface SearchBackend {
  readonly id: string;
  readonly capabilities: SearchBackendCapabilities;
  index(docs: SearchDocument[], ctx?: OperationContext): Promise<void>;
  remove(refs: SearchDocumentRef[], ctx?: OperationContext): Promise<void>;
  search(query: ScopedSearchQuery, ctx?: OperationContext): Promise<SearchPage>;
}
