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
  /** `score` is in (0, 1]; exact matches first, then partial and semantic fused by reciprocal rank (see `mergeHits`). */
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

/**
 * Policy layer over SearchBackends (hybrid ranking: exact first, then reciprocal rank fusion of partial and semantic). Each mode is served by the first registered backend that supports it; modes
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

/** Reciprocal rank fusion constant (Cormack et al.); damps the gap between rank 1 and rank 2. */
export const RRF_K = 60;

interface Candidate {
  base: SearchHit;
  reasons: SearchReason[];
  /** Best normalized backend score among the hits carrying an exact reason (undefined = no exact reason). */
  exact?: number;
  /** Best normalized backend score among all of the object's hits. */
  best: number;
  rrf: number;
  lexical: boolean;
}

/**
 * Hybrid ranking. Exact matches always come first (an identifier typed in full must stay on top), ordered by their
 * normalized backend score. Everything else is fused with reciprocal rank fusion over the lexical (partial) list and
 * the semantic list of each backend response: score = sum over lists of 1/(RRF_K + rank). Ranks count only the
 * non-exact objects, so exact hits do not push fused ones down. Ties break by lexical-before-semantic, then the best
 * backend score, then (connectionId, objectId). Reported scores are in (0, 1]: exact hits occupy (0.5, 1], fused hits
 * (0, 0.5], and the order is never contradicted by the numbers. Ranking depends only on the backends' lists, never on
 * the requested page.
 */
function mergeHits(outcomes: SearchHit[][]): SearchHit[] {
  const candidates = new Map<string, Candidate>();
  const keyOf = (hit: SearchHit): string => `${hit.connectionId}\u0000${hit.objectId}`;
  for (const hit of outcomes.flat()) {
    const existing = candidates.get(keyOf(hit));
    const exactHit = hit.reasons.some((reason) => reason.mode === "exact");
    const lexicalHit = hit.reasons.some((reason) => reason.mode === "partial");
    if (existing) {
      existing.reasons.push(...hit.reasons);
      existing.best = Math.max(existing.best, hit.score);
      existing.lexical ||= lexicalHit || exactHit;
      if (exactHit) {
        existing.exact = Math.max(existing.exact ?? 0, hit.score);
      }
    } else {
      candidates.set(keyOf(hit), {
        base: hit,
        reasons: [...hit.reasons],
        best: hit.score,
        rrf: 0,
        lexical: lexicalHit || exactHit,
        ...(exactHit ? { exact: hit.score } : {}),
      });
    }
  }

  let lists = 0;
  for (const outcome of outcomes) {
    for (const mode of ["partial", "semantic"] as const) {
      const ranked = outcome
        .filter((hit) => hit.reasons.some((reason) => reason.mode === mode) && candidates.get(keyOf(hit))!.exact === undefined)
        .sort((a, b) => b.score - a.score || a.connectionId.localeCompare(b.connectionId) || a.objectId.localeCompare(b.objectId));
      if (ranked.length > 0) {
        lists += 1;
      }
      ranked.forEach((hit, index) => {
        candidates.get(keyOf(hit))!.rrf += 1 / (RRF_K + index + 1);
      });
    }
  }

  const finish = (candidate: Candidate, score: number): SearchHit => ({ ...candidate.base, score: round(Math.max(score, 1e-6)), reasons: dedupeReasons(candidate.reasons) });
  const byId = (a: Candidate, b: Candidate): number => a.base.connectionId.localeCompare(b.base.connectionId) || a.base.objectId.localeCompare(b.base.objectId);
  const all = [...candidates.values()];
  const exact = all.filter((candidate) => candidate.exact !== undefined).sort((a, b) => b.exact! - a.exact! || byId(a, b));
  const maxRrf = Math.max(lists, 1) / (RRF_K + 1);
  const fused = all
    .filter((candidate) => candidate.exact === undefined)
    .sort((a, b) => rrfKey(b) - rrfKey(a) || Number(b.lexical) - Number(a.lexical) || b.best - a.best || byId(a, b));
  return [...exact.map((candidate) => finish(candidate, 0.5 + 0.5 * candidate.exact!)), ...fused.map((candidate) => finish(candidate, (0.5 * candidate.rrf) / maxRrf))];
}

/** RRF sums of equal lists differ by float noise depending on the addition order; compare them rounded. */
function rrfKey(candidate: Candidate): number {
  return Math.round(candidate.rrf * 1e12);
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
