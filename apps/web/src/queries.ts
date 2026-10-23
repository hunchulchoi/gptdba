import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useLocation, useSearchParams } from "react-router";
import type { CollectionSummaryDto } from "@gptdba/core";
import type { SearchResponseDto } from "@gptdba/core";
import { useEnv, useTabs } from "./context";
import { levelAtLeast } from "./lib/levels";
import { tabPath } from "./lib/tabs";
import type { ConnectionLevel } from "@gptdba/core";

export const OBJECT_PAGE_SIZE = 500;

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `?collection=`: only a UUID is a collection; anything else is "invalid" and is never sent or cached as one. */
export function useCollectionRaw(): { raw: string | null; valid: boolean; id: string | undefined } {
  const [params] = useSearchParams();
  const raw = params.get("collection") || null;
  const valid = raw === null || UUID.test(raw);
  return { raw, valid, id: raw !== null && valid ? raw.toLowerCase() : undefined };
}

export function useCollectionParam(): string | undefined {
  return useCollectionRaw().id;
}

export const isActiveRun = (c: CollectionSummaryDto | undefined): boolean => c?.status === "pending" || c?.status === "running";

const dataKey = (cid: string, col: string | undefined, ...rest: unknown[]) => ["conn", cid, "data", col ?? null, ...rest];
const startedKey = (cid: string) => ["conn", cid, "started"];
const collectionsKey = (cid: string) => ["conn", cid, "collections"];

export function useMe(enabled = true) {
  const { api } = useEnv();
  return useQuery({ queryKey: ["me"], queryFn: () => api.me(), enabled });
}

export function useConnections() {
  const { api } = useEnv();
  return useQuery({ queryKey: ["connections"], queryFn: () => api.connections() });
}

export function useConnection(cid: string) {
  const { api } = useEnv();
  return useQuery({ queryKey: ["conn", cid, "info"], queryFn: () => api.connection(cid) });
}

/** The connection level of the signed-in user (system admins hold every level). */
export function useLevel(cid: string | undefined): string | undefined {
  const me = useMe().data;
  if (!me || !cid) {
    return undefined;
  }
  if (me.user.isSystemAdmin) {
    return "admin";
  }
  return me.connections.find((c) => c.connectionId.toLowerCase() === cid.toLowerCase())?.level;
}

export function useCanCollect(cid: string | undefined): boolean {
  return levelAtLeast(useLevel(cid), "collect" satisfies ConnectionLevel);
}

/** The most recent run (any status); polls while it is pending/running. */
export function useLatestCollection(cid: string | undefined) {
  const { api, pollIntervalMs } = useEnv();
  const client = useQueryClient();
  return useQuery({
    queryKey: collectionsKey(cid ?? ""),
    enabled: cid !== undefined,
    queryFn: () => api.collections(cid as string, { limit: 1 }),
    refetchInterval: (query) => {
      const latest = query.state.data?.collections[0];
      // A run this browser started stays "active" until a terminal status for THAT collection id shows up.
      const started = client.getQueryData<string>(startedKey(cid ?? ""));
      const waiting = started !== undefined && !(latest?.id === started && !isActiveRun(latest));
      return isActiveRun(latest) || waiting ? pollIntervalMs : false;
    },
  });
}

/** Records a run started from this browser so polling continues until it reaches a terminal status. */
export function useMarkStarted() {
  const client = useQueryClient();
  return (cid: string, collectionId: string) => client.setQueryData(startedKey(cid), collectionId);
}

/**
 * Everything read from the published snapshot is stale when a run finishes. Detected both as pending/running -> terminal
 * and as a change of the latest succeeded run id (a fast run can be missed between two polls).
 */
export function useCollectionWatcher(cid: string | undefined): void {
  const client = useQueryClient();
  const latest = useLatestCollection(cid).data?.collections[0];
  // Per connection: the watcher is mounted for one connection at a time, but a run can finish while another is shown.
  const seen = useRef(new Map<string, { active: boolean; publishedId: string | null }>());
  const active = isActiveRun(latest);
  const observed = latest !== undefined || client.getQueryData(collectionsKey(cid ?? "")) !== undefined;
  const succeededId = latest?.status === "succeeded" ? latest.id : null;
  const latestId = latest?.id;
  useEffect(() => {
    if (!observed || cid === undefined) {
      return;
    }
    const prev = seen.current.get(cid);
    const finished = prev !== undefined && prev.active && !active;
    const newPublished = prev !== undefined && succeededId !== null && succeededId !== prev.publishedId;
    // Reads cached before this run was published (e.g. fetched while the status request was still in flight).
    const cachedReads = client.getQueryData<{ collectionId?: string }>(dataKey(cid, undefined, "schemas"));
    const staleReads = succeededId !== null && cachedReads?.collectionId !== undefined && cachedReads.collectionId !== succeededId;
    if (finished || newPublished || staleReads) {
      void client.invalidateQueries({ queryKey: ["conn", cid, "data"] });
      // Tagged-object lists are hydrated from the latest collection; the tag list counts only what overlays hold.
      void client.invalidateQueries({ queryKey: ["conn", cid, "tag"] });
      void client.invalidateQueries({ queryKey: ["conn", cid, "tags"] });
    }
    const started = client.getQueryData<string>(startedKey(cid));
    if (started !== undefined && latestId === started && !active) {
      client.removeQueries({ queryKey: startedKey(cid), exact: true });
    }
    seen.current.set(cid, { active, publishedId: succeededId ?? prev?.publishedId ?? null });
  }, [client, cid, active, observed, succeededId, latestId]);
}

export function useSchemas(cid: string, col: string | undefined, enabled = true) {
  const { api } = useEnv();
  return useQuery({ queryKey: dataKey(cid, col, "schemas"), enabled, queryFn: () => api.schemas(cid, col) });
}

export function useObjects(cid: string, schemaId: string, col: string | undefined, enabled = true) {
  const { api } = useEnv();
  return useInfiniteQuery({
    queryKey: dataKey(cid, col, "objects", schemaId),
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.objects(cid, { schema: schemaId, limit: OBJECT_PAGE_SIZE, collection: col, ...(pageParam ? { cursor: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextCursor,
  });
}

export function useObject(cid: string, oid: string | undefined, col: string | undefined, enabled = true) {
  const { api } = useEnv();
  return useQuery({ queryKey: dataKey(cid, col, "object", oid), enabled: enabled && oid !== undefined, queryFn: () => api.object(cid, oid as string, col) });
}

export function useColumns(cid: string, oid: string, col: string | undefined, enabled: boolean) {
  const { api } = useEnv();
  return useQuery({ queryKey: dataKey(cid, col, "columns", oid), enabled, queryFn: () => api.columns(cid, oid, col) });
}

export function useKeys(cid: string, oid: string, col: string | undefined, enabled: boolean) {
  const { api } = useEnv();
  return useQuery({ queryKey: dataKey(cid, col, "keys", oid), enabled, queryFn: () => api.keys(cid, oid, col) });
}

export function useIndexes(cid: string, oid: string, col: string | undefined, enabled: boolean) {
  const { api } = useEnv();
  return useQuery({ queryKey: dataKey(cid, col, "indexes", oid), enabled, queryFn: () => api.indexes(cid, oid, col) });
}

/** DDL is read from the source database: only when asked for (`enabled`), never retried or refetched on its own. */
export function useDdl(cid: string, oid: string, col: string | undefined, enabled: boolean) {
  const { api } = useEnv();
  return useQuery({
    // Outside ["conn", cid, "data"]: a finished collection must not re-query the source DB for DDL.
    queryKey: ["conn", cid, "ddl", col ?? null, oid],
    enabled,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: () => api.ddl(cid, oid, col),
  });
}

export const SEARCH_PAGE_SIZE = 20;

/** Search always covers the latest collection, so its cache key has no collection (and is invalidated with the rest). */
export function useSearch(cid: string, q: string, kind: string | undefined, enabled: boolean, semanticOff = false) {
  const { api, pollIntervalMs } = useEnv();
  return useInfiniteQuery({
    queryKey: dataKey(cid, undefined, "search", q, kind ?? null, semanticOff),
    enabled,
    // While the index is behind the latest collection, keep refetching (all loaded pages) until it catches up.
    refetchInterval: (query: { state: { data?: { pages: SearchResponseDto[] } } }) => {
      const first = query.state.data?.pages[0];
      return first !== undefined && first.indexedCollectionId !== first.collectionId ? pollIntervalMs : false;
    },
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.search(cid, { q, limit: SEARCH_PAGE_SIZE, ...(semanticOff ? { semantic: "0" as const } : {}), ...(kind ? { kind } : {}), ...(pageParam ? { cursor: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextCursor,
  });
}

/** Registers the current screen as a tab once its title is known (view-only params like `?tab=` are not part of the tab). */
export function useRegisterTab(title: string | undefined): void {
  const { open } = useTabs();
  const location = useLocation();
  const url = location.pathname + location.search;
  const path = tabPath(url);
  useEffect(() => {
    if (title) {
      open({ path, title, ...(url !== path ? { url } : {}) });
    }
  }, [open, path, url, title]);
}

/** Semantic status of a connection for the search page: cached per connection, not polled. Same key as the settings tab's. */
export function useSemanticAvailability(cid: string) {
  const { api } = useEnv();
  return useQuery({ queryKey: ["conn", cid, "semantic"], queryFn: () => api.semantic(cid), staleTime: 30_000, enabled: cid !== "" });
}

export const CHANGES_PAGE_SIZE = 100;

export interface ChangesQuery {
  from?: string;
  to?: string;
  kind?: string;
  change?: string;
}

/** Published (succeeded) collections, newest first: the choices for a comparison. One page (the API caps it at 100; retention keeps 30 + pinned). */
export function usePublishedCollections(cid: string) {
  const { api } = useEnv();
  return useQuery({
    queryKey: [...collectionsKey(cid), "published"],
    queryFn: async () => (await api.collections(cid, { limit: 100 })).collections.filter((c) => c.status === "succeeded" && c.publishedAt !== null),
  });
}

/** Changes between two collections (omitted = latest published vs the one before it). Paged by cursor. */
export function useChanges(cid: string, q: ChangesQuery, enabled = true) {
  const { api } = useEnv();
  interface Param {
    cursor: string;
    from: string;
    to: string;
  }
  return useInfiniteQuery({
    queryKey: dataKey(cid, undefined, "changes", q.from ?? null, q.to ?? null, q.kind ?? null, q.change ?? null),
    enabled,
    initialPageParam: undefined as Param | undefined,
    // Later pages pin the pair page 1 resolved: a collection published in between must not change what the cursor means.
    queryFn: ({ pageParam }) => api.changes(cid, { ...q, ...(pageParam ? { from: pageParam.from, to: pageParam.to, cursor: pageParam.cursor } : {}), limit: CHANGES_PAGE_SIZE }),
    getNextPageParam: (last): Param | undefined => (last.nextCursor ? { cursor: last.nextCursor, from: last.from.id, to: last.to.id } : undefined),
  });
}

export function useObjectChanges(cid: string, oid: string | undefined, q: { from?: string; to?: string }, enabled = true) {
  const { api } = useEnv();
  return useQuery({
    queryKey: dataKey(cid, undefined, "objectChanges", oid, q.from ?? null, q.to ?? null),
    enabled: enabled && oid !== undefined,
    queryFn: () => api.objectChanges(cid, oid as string, q),
  });
}

/** Counts only (one object requested): for the overview card. */
export function useChangesSummary(cid: string) {
  const { api } = useEnv();
  return useQuery({ queryKey: dataKey(cid, undefined, "changesSummary"), queryFn: () => api.changes(cid, { limit: 1 }) });
}

/** GPTWEB-25: what an object uses / what uses it (usedBy reaches `depth` hops). */
export function useDependencies(cid: string, oid: string, col: string | undefined, depth: number, enabled = true) {
  const { api } = useEnv();
  return useQuery({ queryKey: dataKey(cid, col, "dependencies", oid, depth), enabled, queryFn: () => api.dependencies(cid, oid, { depth, ...(col ? { collection: col } : {}) }) });
}

// ── GPTWEB-27: comparison between environments ──────────────────────────────────────────────────────────────

export const COMPARE_PAGE_SIZE = 100;
const compareKey = (...rest: unknown[]) => ["comparisons", ...rest];

export interface CompareQuery {
  base?: string;
  target?: string;
  kind?: string;
  change?: string;
}

export function useComparisons() {
  const { api } = useEnv();
  return useQuery({ queryKey: compareKey("list"), queryFn: () => api.comparisons() });
}

export function useComparisonResult(id: string, q: CompareQuery, enabled = true) {
  const { api } = useEnv();
  interface Param {
    cursor: string;
    base: string;
    target: string;
  }
  return useInfiniteQuery({
    queryKey: compareKey("result", id, q.base ?? null, q.target ?? null, q.kind ?? null, q.change ?? null),
    enabled,
    initialPageParam: undefined as Param | undefined,
    // Later pages pin the pair page 1 resolved (same rule as GPTWEB-23).
    queryFn: ({ pageParam }) => api.comparisonResult(id, { ...q, ...(pageParam ? { base: pageParam.base, target: pageParam.target, cursor: pageParam.cursor } : {}), limit: COMPARE_PAGE_SIZE }),
    getNextPageParam: (last): Param | undefined => (last.nextCursor ? { cursor: last.nextCursor, base: last.base.collection.id, target: last.target.collection.id } : undefined),
  });
}

export function useComparisonObject(id: string, oid: string | undefined, q: { base?: string; target?: string }, enabled = true) {
  const { api } = useEnv();
  return useQuery({
    queryKey: compareKey("object", id, oid, q.base ?? null, q.target ?? null),
    enabled: enabled && oid !== undefined,
    queryFn: () => api.comparisonObject(id, oid as string, q),
  });
}

/** Schema names of a connection's latest published collection, for the mapping pickers. */
export function useSchemaNames(cid: string) {
  const { api } = useEnv();
  return useQuery({ queryKey: ["conn", cid, "schemaNames"], enabled: cid !== "", queryFn: async () => (await api.schemas(cid)).schemas.map((x) => x.name) });
}
