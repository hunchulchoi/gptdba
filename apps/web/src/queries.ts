import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useLocation, useSearchParams } from "react-router";
import type { CollectionSummaryDto } from "@gptdba/core";
import { useEnv, useTabs } from "./context";
import { levelAtLeast } from "./lib/levels";
import type { ConnectionLevel } from "@gptdba/core";

export const OBJECT_PAGE_SIZE = 500;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export function useMe() {
  const { api } = useEnv();
  return useQuery({ queryKey: ["me"], queryFn: () => api.me() });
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

/** Registers the current screen as a tab once its title is known. */
export function useRegisterTab(title: string | undefined): void {
  const { open } = useTabs();
  const location = useLocation();
  const path = location.pathname + location.search;
  useEffect(() => {
    if (title) {
      open({ path, title });
    }
  }, [open, path, title]);
}
