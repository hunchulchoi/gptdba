import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import type { AuditFilters } from "./api/endpoints";
import { useEnv } from "./context";

export function useAdapters(enabled = true) {
  const { api } = useEnv();
  return useQuery({ queryKey: ["adapters"], queryFn: () => api.adapters(), enabled, staleTime: 5 * 60_000 });
}

export function useAdminConnections(includeArchived: boolean, enabled = true) {
  const { api } = useEnv();
  return useQuery({ queryKey: ["connections", "admin", includeArchived], queryFn: () => api.connectionList(includeArchived), enabled });
}

export function useExclusions(cid: string) {
  const { api } = useEnv();
  return useQuery({ queryKey: ["conn", cid, "exclusions"], queryFn: () => api.exclusions(cid), staleTime: 0, gcTime: 0 });
}

export function useGrants(cid: string) {
  const { api } = useEnv();
  return useQuery({ queryKey: ["conn", cid, "permissions"], queryFn: () => api.permissions(cid), staleTime: 0, gcTime: 0 });
}

export function useUserSearch(q: string, limit: number, enabled = true) {
  const { api } = useEnv();
  return useQuery({ queryKey: ["users", q, limit], queryFn: () => api.users({ q: q || undefined, limit }), enabled, staleTime: 0 });
}

/** Semantic-search status; polls while documents are still waiting for their vectors. */
export function useSemanticStatus(cid: string) {
  const { api, pollIntervalMs } = useEnv();
  return useQuery({
    queryKey: ["conn", cid, "semantic"],
    queryFn: () => api.semantic(cid),
    staleTime: 0,
    refetchInterval: (query: { state: { data?: { enabled: boolean; counts: { pending: number } } } }) => {
      const d = query.state.data;
      return d !== undefined && d.enabled && d.counts.pending > 0 ? pollIntervalMs : false;
    },
  });
}

/** GPTWEB-26: the signed-in user's API tokens (metadata only; the secret never enters the cache). */
export function useMyTokens() {
  const { api } = useEnv();
  return useQuery({ queryKey: ["me", "tokens"], queryFn: () => api.myTokens(), staleTime: 0 });
}

/** GPTWEB-38: the signed-in user's passkeys. */
export function useMyPasskeys() {
  const { api } = useEnv();
  return useQuery({ queryKey: ["me", "passkeys"], queryFn: () => api.passkeys(), staleTime: 0 });
}

/** GPTWEB-38: a user's passkeys (system admin). */
export function useUserPasskeys(uid: string) {
  const { api } = useEnv();
  return useQuery({ queryKey: ["users", "passkeys", uid], queryFn: () => api.userPasskeys(uid), staleTime: 0 });
}

/** GPTWEB-31: audit log (system admin), newest first, cursor paging; filters are part of the key. */
export function useAuditLog(filters: AuditFilters) {
  const { api } = useEnv();
  return useInfiniteQuery({
    queryKey: ["admin", "audit", filters],
    staleTime: 0,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.audit({ ...filters, limit: 100, ...(pageParam ? { cursor: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextCursor,
  });
}
