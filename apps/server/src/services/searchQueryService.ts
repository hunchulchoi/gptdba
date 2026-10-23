import {
  AuthUser,
  InvalidArgumentError,
  MetadataRepository,
  NotFoundError,
  ObjectSummaryDto,
  OverlayRepository,
  PermissionService,
  SchemaObjectKind,
  SearchMode,
  SearchResponseDto,
  SearchService,
  SensitiveCategory,
} from "@gptdba/core";
import { namesOf, toObjectDto } from "./metadataQueryService";

export const MAX_SEARCH_TEXT = 200;
export const SEARCH_KINDS: readonly SchemaObjectKind[] = ["table", "view", "procedure", "function", "package", "trigger", "sequence"];

export interface SearchParams {
  q: string | undefined;
  kind?: string;
  schema?: string;
  limit?: number;
  cursor?: string;
  /** `0` = lexical only: the query is not embedded (nothing leaves the server), `1` = default. */
  semantic?: string;
}

export interface SearchQueryDeps {
  search: SearchService;
  metadata: MetadataRepository;
  permissions: PermissionService;
  /** Confirmed sensitive columns are listed on hits (GPTWEB-29). Absent = never. */
  overlays?: OverlayRepository;
  /** The collection the index reflects for a connection (null = nothing indexed). */
  indexedCollectionId(connectionId: string): Promise<string | null>;
  /** Semantic state of a connection (GPTWEB-19). Absent = semantic search is not available. */
  semantic?: { state(connectionId: string): Promise<"off" | "partial" | "ready"> };
}

/**
 * Metadata search of one connection (GPTWEB-9 §1.3). The scope handed to the backend is built here from the
 * authorized connection id; nothing in the request can widen it. Hits are re-read from the latest published
 * collection, so an index that lags behind never shows objects that no longer exist.
 */
export class SearchQueryService {
  constructor(private readonly deps: SearchQueryDeps) {}

  async search(actor: AuthUser, connectionId: string, params: SearchParams): Promise<SearchResponseDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const text = (params.q ?? "").trim();
    if (text.length === 0 || Array.from(text).length > MAX_SEARCH_TEXT) {
      throw new InvalidArgumentError(`Search text must be 1 to ${MAX_SEARCH_TEXT} characters`);
    }
    const kinds = parseKinds(params.kind);
    if (params.semantic !== undefined && params.semantic !== "0" && params.semantic !== "1") {
      throw new InvalidArgumentError("semantic must be 0 or 1");
    }

    const reader = this.deps.metadata.forConnection(connectionId);
    const latest = await reader.getLatestCollection();
    if (!latest) {
      throw new NotFoundError("Collection", `latest of ${connectionId}`);
    }
    // Read BEFORE searching: if indexing commits in between, the hits may be newer than this id, never older, so a
    // lagging index is reported as lagging (the client keeps polling) and never as current by mistake.
    const indexedCollectionId = await this.deps.indexedCollectionId(connectionId);
    // The semantic leg runs only when the caller did not switch it off and an admin opted this connection in.
    const semanticState = params.semantic === "0" || !this.deps.semantic ? "off" : await this.deps.semantic.state(connectionId);
    const response = await this.deps.search.search({
      text,
      ...(semanticState === "off" ? { modes: ["exact", "partial"] as SearchMode[] } : {}),
      scope: { connectionIds: [connectionId], ...(params.schema === undefined ? {} : { schemaIds: [params.schema] }), ...(kinds === undefined ? {} : { kinds }) },
      ...(params.limit === undefined ? {} : { limit: params.limit }),
      ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
    });

    const names = namesOf((await reader.listSchemas({ collectionId: latest.id })).data);
    const found = await Promise.all(
      response.hits.map(async (hit) => {
        const object = (await reader.getSchemaObject(hit.objectId, { collectionId: latest.id })).data;
        return object ? { hit, object: toObjectDto(object, names) } : undefined;
      }),
    );
    const hits = found
      .filter((entry): entry is { hit: (typeof response.hits)[number]; object: ObjectSummaryDto } => entry !== undefined)
      .map(({ hit, object }) => ({ object, score: hit.score, reasons: hit.reasons.map((reason) => ({ mode: reason.mode, detail: reason.detail })) }));
    const sensitive = await this.sensitiveColumns(reader, connectionId, latest.id, hits.map((hit) => hit.object.id));

    return {
      connectionId,
      collectionId: latest.id,
      query: text,
      hits: hits.map((hit) => (sensitive.has(hit.object.id) ? { ...hit, sensitiveColumns: sensitive.get(hit.object.id) } : hit)),
      ...(response.nextCursor === undefined ? {} : { nextCursor: response.nextCursor }),
      degraded: response.degraded.map((entry) => ({ mode: entry.mode, code: entry.code })),
      indexedCollectionId,
      semantic: semanticState === "off" ? "off" : response.degraded.some((entry) => entry.mode === "semantic") ? "failed" : semanticState,
    };
  }

  /** Confirmed sensitive columns (name and category) of the hit objects that exist in the collection. */
  private async sensitiveColumns(
    reader: ReturnType<MetadataRepository["forConnection"]>,
    connectionId: string,
    collectionId: string,
    objectIds: string[],
  ): Promise<Map<string, { columnId: string; name: string; category: SensitiveCategory }[]>> {
    const out = new Map<string, { columnId: string; name: string; category: SensitiveCategory }[]>();
    if (!this.deps.overlays || objectIds.length === 0) {
      return out;
    }
    const wanted = new Set(objectIds);
    const confirmed = (await this.deps.overlays.listColumnOverlays(connectionId)).filter(
      (entry) => entry.value.sensitiveStatus === "confirmed" && entry.value.sensitiveCategory !== undefined && entry.value.objectId !== undefined && wanted.has(entry.value.objectId),
    );
    if (confirmed.length === 0) {
      return out;
    }
    const columns = (await reader.getColumns([...new Set(confirmed.map((entry) => entry.value.objectId as string))], { collectionId })).data;
    for (const entry of confirmed) {
      const objectId = entry.value.objectId as string;
      const column = (columns[objectId] ?? []).find((candidate) => candidate.id === entry.value.columnId);
      if (column) {
        out.set(objectId, [...(out.get(objectId) ?? []), { columnId: column.id, name: column.name, category: entry.value.sensitiveCategory as SensitiveCategory }]);
      }
    }
    return out;
  }
}

function parseKinds(value: string | undefined): SchemaObjectKind[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const kinds = value.split(",");
  if (kinds.length === 0 || kinds.some((kind) => !SEARCH_KINDS.includes(kind as SchemaObjectKind))) {
    throw new InvalidArgumentError("Unknown object kind");
  }
  return [...new Set(kinds)] as SchemaObjectKind[];
}
