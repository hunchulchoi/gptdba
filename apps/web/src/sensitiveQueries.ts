import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SensitiveDecisionsWriteDto } from "@gptdba/core";
import { useEnv } from "./context";
import { refreshOverlayData } from "./overlayQueries";

// GPTWEB-29. Decisions live in the latest collection's overlay: no collection id in the keys.
export const SENSITIVE_PAGE_SIZE = 100;
export const sensitiveKey = (cid: string) => ["conn", cid, "sensitive"];

export type SensitiveTab = "candidate" | "confirmed" | "dismissed";

export interface SensitiveFilters {
  status: SensitiveTab;
  schema?: string;
  category?: string;
}

export function useSensitive(cid: string, f: SensitiveFilters) {
  const { api } = useEnv();
  return useInfiniteQuery({
    queryKey: [...sensitiveKey(cid), f.status, f.schema ?? null, f.category ?? null],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.sensitive(cid, { status: f.status, schema: f.schema, category: f.category, limit: SENSITIVE_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextCursor,
  });
}

/** Writes decisions; afterwards refetches the lists and the column/search data that show the badges. */
export function useSensitiveDecisions(cid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: SensitiveDecisionsWriteDto) => api.writeSensitiveDecisions(cid, body),
    onSettled: () => {
      void client.invalidateQueries({ queryKey: sensitiveKey(cid) });
      refreshOverlayData(client, cid);
    },
  });
}

/** Row preview reads the source database: only when its tab is open, never refetched on its own. */
export function usePreview(cid: string, oid: string, col: string | undefined) {
  const { api } = useEnv();
  return useQuery({
    queryKey: ["conn", cid, "preview", col ?? null, oid],
    retry: false,
    refetchOnWindowFocus: false,
    queryFn: () => api.preview(cid, oid, { collection: col }),
  });
}
