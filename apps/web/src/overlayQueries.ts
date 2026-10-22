import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { ColumnOverlayWriteDto, ObjectOverlayWriteDto, RelationWriteDto } from "@gptdba/core";
import { ApiRequestError } from "./api/http";
import { useEnv } from "./context";
import { levelAtLeast } from "./lib/levels";
import { useLevel } from "./queries";

// GPTWEB-11. Overlay data is team data on the LATEST collection: none of these keys carries a collection id.
// They live beside (not under) ["conn", cid, "data"] so a finished run does not refetch them; writes invalidate what they touch.
export const relationsKey = (cid: string, oid?: string) => ["conn", cid, "relations", oid ?? null];
export const historyKey = (cid: string, type: string, key: string) => ["conn", cid, "history", type, key];
export const favoritesKey = (cid: string) => ["conn", cid, "favorites"];
export const tagsKey = (cid: string) => ["conn", cid, "tags"];
export const taggedKey = (cid: string, tag: string) => ["conn", cid, "tag", tag];

export const HISTORY_PAGE_SIZE = 50;

/** Edit rights (system admins hold every level). */
export function useCanEdit(cid: string | undefined): boolean {
  return levelAtLeast(useLevel(cid), "edit");
}

/** `["conn", cid, "data", col, <name>, ...]` queries whose name is listed: object detail, columns, search, ERD graphs. */
function invalidateData(client: QueryClient, cid: string, names: readonly string[]): Promise<void> {
  return client.invalidateQueries({
    predicate: (q) => q.queryKey[0] === "conn" && q.queryKey[1] === cid && q.queryKey[2] === "data" && typeof q.queryKey[4] === "string" && names.includes(q.queryKey[4]),
  });
}

const GRAPHS = ["around-graph", "diagram-graph"];

function afterWrite(client: QueryClient, cid: string, names: readonly string[]) {
  void invalidateData(client, cid, names);
  for (const part of ["history", "tags", "tag", "relations"]) {
    void client.invalidateQueries({ queryKey: ["conn", cid, part] });
  }
}

/** After "load the current value": refetch what a failed write was based on. */
export function refreshOverlayData(client: QueryClient, cid: string): void {
  afterWrite(client, cid, ["object", "columns", "search", ...GRAPHS]);
}

export interface ConflictInfo {
  /** The server's current value; null/undefined when the target no longer exists. */
  current: Record<string, unknown> | null;
}

/** A 409 VERSION_CONFLICT with the server's current value, else undefined. */
export function conflictOf(error: unknown): ConflictInfo | undefined {
  if (!(error instanceof ApiRequestError) || error.status !== 409 || error.code !== "VERSION_CONFLICT") {
    return undefined;
  }
  const body = error.body as { current?: unknown } | undefined;
  const current = body?.current;
  return { current: typeof current === "object" && current !== null ? (current as Record<string, unknown>) : null };
}

export function useTags(cid: string, enabled = true) {
  const { api } = useEnv();
  return useQuery({ queryKey: tagsKey(cid), enabled, queryFn: () => api.tags(cid) });
}

export function useTaggedObjects(cid: string, tag: string) {
  const { api } = useEnv();
  return useQuery({ queryKey: taggedKey(cid, tag), queryFn: () => api.taggedObjects(cid, tag) });
}

export function useFavorites(cid: string | undefined) {
  const { api } = useEnv();
  return useQuery({ queryKey: favoritesKey(cid ?? ""), enabled: cid !== undefined, queryFn: () => api.favorites(cid as string) });
}

export function useToggleFavorite(cid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ oid, on }: { oid: string; on: boolean }) => (on ? api.addFavorite(cid, oid) : api.removeFavorite(cid, oid)),
    onSettled: () => client.invalidateQueries({ queryKey: favoritesKey(cid) }),
  });
}

/** Relations of an object (source or target); `oid` undefined = all of the connection. */
export function useRelations(cid: string, oid: string | undefined, enabled = true) {
  const { api } = useEnv();
  return useQuery({ queryKey: relationsKey(cid, oid), enabled, queryFn: () => api.relations(cid, oid) });
}

/** History of an object plus its column overlays and the relations touching it (deleted ones included), newest first. */
export function useObjectHistory(cid: string, objectId: string) {
  const { api } = useEnv();
  return useInfiniteQuery({
    queryKey: historyKey(cid, "objectId", objectId),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.history(cid, { objectId, limit: HISTORY_PAGE_SIZE, ...(pageParam ? { before: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextBefore,
  });
}

export function useSaveObjectOverlay(cid: string, oid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: ObjectOverlayWriteDto) => api.putObjectOverlay(cid, oid, body),
    onSuccess: () => afterWrite(client, cid, ["object", "search", ...GRAPHS]),
  });
}

export function useSaveColumnOverlay(cid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ colId, body }: { colId: string; body: ColumnOverlayWriteDto }) => api.putColumnOverlay(cid, colId, body),
    onSuccess: () => afterWrite(client, cid, ["columns", "search"]),
  });
}

/** Any relation change redraws the ERD (dashed virtual FK / dotted semantic edges). */
export function useRelationMutations(cid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  const done = () => afterWrite(client, cid, ["search", ...GRAPHS]);
  return {
    create: useMutation({ mutationFn: (body: RelationWriteDto) => api.createRelation(cid, body), onSuccess: done }),
    update: useMutation({ mutationFn: ({ rid, body }: { rid: string; body: RelationWriteDto }) => api.updateRelation(cid, rid, body), onSuccess: done }),
    remove: useMutation({ mutationFn: ({ rid, expectedVersion }: { rid: string; expectedVersion: number }) => api.deleteRelation(cid, rid, expectedVersion), onSuccess: done }),
  };
}

export function errorText(error: unknown, fallback: string): string {
  return error instanceof ApiRequestError && error.message ? error.message : fallback;
}
