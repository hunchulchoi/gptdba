import {
  GptdbaError,
  InvalidArgumentError,
  OperationCancelledError,
  OperationContext,
  OperationTimeoutError,
  UnsupportedCapabilityError,
  withOperationContext,
} from "../errors";
import {
  SEARCH_MODE_PRIORITY,
  ScopedSearchQuery,
  SearchBackend,
  SearchHit,
  SearchMode,
  SearchReason,
  SearchScope,
} from "../ports/searchBackend";

export interface SearchRequest {
  text: string;
  /** Defaults to every mode some registered backend supports. */
  modes?: SearchMode[];
  /** Trusted, injected by the server. */
  scope: SearchScope;
  limit?: number;
  cursor?: string;
}

/** Marks that a requested mode could not be served and what happened instead. */
export interface SearchDegradation {
  mode: SearchMode;
  reason: "backend_error";
  /** Error code when the backend failed with a GptdbaError, otherwise "UNKNOWN". */
  code: string;
  /** Mode the results fall back to, when any. */
  fallbackMode?: SearchMode;
}

export interface SearchResponse {
  /** `score` is normalized to (0, 1]; ordering is exact > partial > semantic, then score. */
  hits: SearchHit[];
  nextCursor?: string;
  degraded: SearchDegradation[];
}

export const DEFAULT_SEARCH_LIMIT = 20;
export const MAX_SEARCH_LIMIT = 100;
/**
 * Merging pages across backends re-reads from rank 0; deeper than this is rejected. Every backend call asks for this
 * many hits whatever the page, so the merged ordering never depends on the requested page (stable cursors).
 */
export const MAX_SEARCH_WINDOW = 1000;

const MODE_WEIGHT: Record<SearchMode, number> = { exact: 1, partial: 0.6, semantic: 0.4 };

/**
 * Policy layer over SearchBackends. Each mode is served by the first registered backend that supports it; modes
 * sharing a backend are sent in one call. Hits are deduped by (connectionId, objectId) with reasons merged. A failing
 * semantic backend never fails the search: it degrades to lexical results and says so in `degraded`.
 */
export class SearchService {
  constructor(private readonly backends: readonly SearchBackend[]) {}

  availableModes(): SearchMode[] {
    return SEARCH_MODE_PRIORITY.filter((mode) => this.backendFor(mode) !== undefined);
  }

  async search(request: SearchRequest, ctx?: OperationContext): Promise<SearchResponse> {
    const text = request.text.trim();
    if (!text) {
      throw new InvalidArgumentError("Search text must not be empty");
    }
    const limit = request.limit ?? DEFAULT_SEARCH_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SEARCH_LIMIT) {
      throw new InvalidArgumentError(`Search limit must be an integer between 1 and ${MAX_SEARCH_LIMIT}`);
    }
    const offset = parseOffset(request.cursor);
    if (offset + limit + 1 > MAX_SEARCH_WINDOW) {
      throw new InvalidArgumentError(`Search paging is limited to the first ${MAX_SEARCH_WINDOW} results`);
    }

    const modes = this.resolveModes(request.modes);
    if (request.scope.connectionIds.length === 0) {
      return { hits: [], degraded: [] };
    }

    // One deadline for the whole search (fallbacks included); backends only get its derived signal.
    return withOperationContext(
      ctx,
      async (signal) => {
        const degraded: SearchDegradation[] = [];
        const outcomes = await this.runModes(modes, text, request.scope, MAX_SEARCH_WINDOW, { signal }, degraded);
        const merged = mergeHits(outcomes);
        const page = merged.slice(offset, offset + limit);
        const hasMore = merged.length > offset + limit;

        return {
          hits: page,
          ...(hasMore ? { nextCursor: `m:${offset + limit}` } : {}),
          degraded,
        };
      },
      "search",
    );
  }

  private resolveModes(requested: SearchMode[] | undefined): SearchMode[] {
    const modes = requested ?? this.availableModes();
    if (modes.length === 0) {
      throw new UnsupportedCapabilityError("search", "any search mode (no backend registered)");
    }
    for (const mode of modes) {
      if (!this.backendFor(mode)) {
        throw new UnsupportedCapabilityError("search", `${mode} search`);
      }
    }
    return SEARCH_MODE_PRIORITY.filter((mode) => modes.includes(mode));
  }

  private backendFor(mode: SearchMode): SearchBackend | undefined {
    return this.backends.find((backend) => backend.capabilities.modes.includes(mode));
  }

  private async runModes(
    modes: SearchMode[],
    text: string,
    scope: SearchScope,
    window: number,
    ctx: OperationContext | undefined,
    degraded: SearchDegradation[],
  ): Promise<SearchHit[][]> {
    const byBackend = new Map<SearchBackend, SearchMode[]>();
    for (const mode of modes) {
      const backend = this.backendFor(mode)!;
      byBackend.set(backend, [...(byBackend.get(backend) ?? []), mode]);
    }

    const calls = [...byBackend].map(async ([backend, backendModes]) => {
      const run = async (callModes: SearchMode[]) =>
        normalize((await backend.search({ text, modes: callModes, scope, limit: window }, ctx)).hits);
      try {
        return { lexical: backendModes.some((m) => m !== "semantic"), hits: await run(backendModes) };
      } catch (error) {
        if (isInterruption(error) || !backendModes.includes("semantic")) {
          throw error;
        }
        // Embedding outage: keep whatever lexical modes this backend can still serve.
        const lexicalModes = backendModes.filter((mode) => mode !== "semantic");
        const hits = lexicalModes.length > 0 ? await run(lexicalModes) : [];
        return { lexical: lexicalModes.length > 0, hits, semanticError: error };
      }
    });
    const results = await Promise.all(calls);

    const outcomes = results.map((result) => result.hits);
    const failures = results.flatMap((result) => ("semanticError" in result ? [result.semanticError] : []));
    if (failures.length > 0) {
      const lexicalServed = results.some((result) => result.lexical);
      const fallbackMode = lexicalServed ? undefined : await this.lexicalFallback(text, scope, window, ctx, outcomes);
      if (!lexicalServed && !fallbackMode) {
        throw failures[0];
      }
      for (const error of failures) {
        degraded.push({
          mode: "semantic",
          reason: "backend_error",
          code: error instanceof GptdbaError ? error.code : "UNKNOWN",
          ...(fallbackMode ? { fallbackMode } : {}),
        });
      }
    }
    return outcomes;
  }

  /** Semantic was the only requested mode and failed: serve the same text lexically if some backend can. */
  private async lexicalFallback(
    text: string,
    scope: SearchScope,
    window: number,
    ctx: OperationContext | undefined,
    outcomes: SearchHit[][],
  ): Promise<SearchMode | undefined> {
    const mode = (["partial", "exact"] as const).find((candidate) => this.backendFor(candidate));
    if (!mode) {
      return undefined;
    }
    const backend = this.backendFor(mode)!;
    const page = await backend.search({ text, modes: [mode], scope, limit: window }, ctx);
    outcomes.push(normalize(page.hits));
    return mode;
  }
}

function isInterruption(error: unknown): boolean {
  return error instanceof OperationCancelledError || error instanceof OperationTimeoutError;
}

function parseOffset(cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }
  const match = /^m:(\d+)$/.exec(cursor);
  if (!match) {
    throw new InvalidArgumentError("Invalid search cursor");
  }
  return Number(match[1]);
}

/** Scales one backend response so its best hit is 1; scores from different backends are not comparable raw. */
function normalize(hits: SearchHit[]): SearchHit[] {
  const max = Math.max(0, ...hits.map((hit) => hit.score));
  return hits.map((hit) => ({ ...hit, score: max > 0 ? hit.score / max : 1 }));
}

function bestMode(hit: SearchHit): SearchMode {
  return SEARCH_MODE_PRIORITY.find((mode) => hit.reasons.some((reason) => reason.mode === mode)) ?? "semantic";
}

/**
 * Ranking depends only on each object's own hits: the winning mode is the best mode among all its reasons, its score
 * is the best normalized score among the backend hits that carry that mode, and ties break by (connectionId, objectId).
 */
function mergeHits(outcomes: SearchHit[][]): SearchHit[] {
  const groups = new Map<string, SearchHit[]>();
  for (const hit of outcomes.flat()) {
    const key = `${hit.connectionId}\u0000${hit.objectId}`;
    groups.set(key, [...(groups.get(key) ?? []), hit]);
  }

  return [...groups.values()]
    .map((group) => {
      const reasons = dedupeReasons(group.flatMap((hit) => hit.reasons));
      const mode = bestMode({ ...group[0], reasons });
      const score = Math.max(...group.filter((hit) => hit.reasons.some((reason) => reason.mode === mode)).map((hit) => hit.score));
      return { hit: { ...group[0], score: round(MODE_WEIGHT[mode] * score), reasons }, tier: SEARCH_MODE_PRIORITY.indexOf(mode) };
    })
    .sort(
      (a, b) =>
        a.tier - b.tier ||
        b.hit.score - a.hit.score ||
        a.hit.connectionId.localeCompare(b.hit.connectionId) ||
        a.hit.objectId.localeCompare(b.hit.objectId),
    )
    .map(({ hit }) => hit);
}

function dedupeReasons(reasons: SearchReason[]): SearchReason[] {
  const seen = new Set<string>();
  return reasons.filter((reason) => {
    const key = `${reason.mode}\u0000${reason.detail}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function round(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}
