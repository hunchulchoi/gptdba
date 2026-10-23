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
  SearchHit,
  SearchResponseDto,
  SearchService,
  SensitiveCategory,
  resolveTermQuery,
  DEFAULT_SEARCH_LIMIT,
} from "@gptdba/core";
import type { GlossaryIndexProvider } from "./glossaryIndexProvider";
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
  /** GPTWEB-28: a query that is exactly a standard term or word name also searches its physical name. Absent = no expansion. */
  glossary?: Pick<GlossaryIndexProvider, "current">;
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
    const scope = { connectionIds: [connectionId], ...(params.schema === undefined ? {} : { schemaIds: [params.schema] }), ...(kinds === undefined ? {} : { kinds }) };
    const limit = params.limit ?? DEFAULT_SEARCH_LIMIT;
    // First page only: expansion hits come first and the base search gets the rest of the page (see `expand`).
    const expansion = params.cursor === undefined ? await this.expand(text, scope, limit) : undefined;
    const keep = Math.min(expansion?.hits.length ?? 0, Math.max(limit - 1, 0));
    const response = await this.deps.search.search({
      text,
      ...(semanticState === "off" ? { modes: ["exact", "partial"] as SearchMode[] } : {}),
      scope,
      ...(params.limit === undefined && keep === 0 ? {} : { limit: limit - keep }),
      ...(params.cursor === undefined ? {} : { cursor: params.cursor }),
    });
    let allHits = response.hits;
    if (expansion) {
      const kept = expansion.hits.slice(0, keep);
      const keptIds = new Set(kept.map((hit) => hit.objectId));
      allHits = [...kept, ...response.hits.filter((hit) => !keptIds.has(hit.objectId))];
      if (response.nextCursor === undefined) {
        // The plain query is exhausted (no later page exists), so the expansion hits that did not fit may fill the page.
        const present = new Set(allHits.map((hit) => hit.objectId));
        allHits.push(...expansion.hits.slice(keep).filter((hit) => !present.has(hit.objectId)).slice(0, Math.max(limit - allHits.length, 0)));
      }
    }

    const names = namesOf((await reader.listSchemas({ collectionId: latest.id })).data);
    const found = await Promise.all(
      allHits.map(async (hit) => {
        const object = (await reader.getSchemaObject(hit.objectId, { collectionId: latest.id })).data;
        return object ? { hit, object: toObjectDto(object, names) } : undefined;
      }),
    );
    const hits = found
      .filter((entry): entry is { hit: SearchHit; object: ObjectSummaryDto } => entry !== undefined)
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
      ...(expansion?.expandedFrom ? { expandedFrom: expansion.expandedFrom } : {}),
    };
  }

  /**
   * GPTWEB-28 §5. When the text is exactly a term or word name (고객번호), the physical names (CUST_NO) are searched too
   * (lexical only: the glossary adds names, not meaning). Candidates are deduped (reasons merged), exact matches first,
   * then by score, at most `limit`. The first `limit - 1` of them lead the page (so at least one slot stays for the plain
   * query), and the plain query then runs with `limit - k`: the page never exceeds `limit` and the plain cursor is exact,
   * nothing is skipped. Plain hits that repeat a leading expansion hit are dropped from this page; a later page may show
   * such an object again (accepted). When the plain query has no later page, leftover candidates fill the free slots.
   */
  private async expand(text: string, scope: Parameters<SearchService["search"]>[0]["scope"], limit: number): Promise<{ hits: SearchHit[]; expandedFrom: { query: string; physical: string[] } } | undefined> {
    if (!this.deps.glossary) {
      return undefined;
    }
    const { index } = await this.deps.glossary.current();
    const physical = [...new Set(resolveTermQuery(index, text).map((entry) => entry.physical))].filter((name) => name.toLowerCase() !== text.toLowerCase());
    if (physical.length === 0) {
      return undefined;
    }
    const merged = new Map<string, SearchHit>();
    for (const name of physical) {
      const extra = await this.deps.search.search({ text: name, modes: ["exact", "partial"], scope, limit });
      for (const hit of extra.hits) {
        const current = merged.get(hit.objectId);
        if (!current) {
          merged.set(hit.objectId, hit);
        } else {
          const seen = new Set(current.reasons.map((reason) => `${reason.mode}|${reason.detail}`));
          merged.set(hit.objectId, { ...current, score: Math.max(current.score, hit.score), reasons: [...current.reasons, ...hit.reasons.filter((reason) => !seen.has(`${reason.mode}|${reason.detail}`))] });
        }
      }
    }
    const exact = (hit: SearchHit): number => (hit.reasons.some((reason) => reason.mode === "exact") ? 0 : 1);
    const hits = [...merged.values()].sort((a, b) => exact(a) - exact(b) || b.score - a.score).slice(0, limit);
    return { hits, expandedFrom: { query: text, physical } };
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
