import { useInfiniteQuery, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { ClassificationDecisionWriteDto, ClassificationSettingsWriteDto, ClassificationStage, ObjectClassificationDto } from "@gptdba/core";
import { useEnv } from "./context";
import { refreshOverlayData } from "./overlayQueries";

// GPTWEB-33. Recommendations belong to the latest collection: none of these keys carries a collection id.
export const CLASSIFICATION_PAGE_SIZE = 50;
export const classificationKey = (cid: string) => ["conn", cid, "classification"];

export interface ClassificationFilters {
  status?: string;
  business?: string;
  role?: string;
  decision?: string;
}

/** Settings and progress; polls while analyses are waiting. */
export function useClassificationSettings(cid: string, enabled = true) {
  const { api, pollIntervalMs } = useEnv();
  return useQuery({
    queryKey: [...classificationKey(cid), "settings"],
    queryFn: () => api.classification(cid),
    enabled,
    staleTime: 0,
    refetchInterval: (query: { state: { data?: { enabled: boolean; counts: { pending: number; requested: number } } } }) => {
      const d = query.state.data;
      return d !== undefined && d.enabled && d.counts.pending + d.counts.requested > 0 ? pollIntervalMs : false;
    },
  });
}

function refresh(client: QueryClient, cid: string) {
  void client.invalidateQueries({ queryKey: classificationKey(cid) });
}

export function useClassificationSettingsWrite(cid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: ClassificationSettingsWriteDto) => api.putClassification(cid, body),
    onSuccess: () => refresh(client, cid),
  });
}

export function useClassificationRetry(cid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({ mutationFn: () => api.retryClassification(cid), onSuccess: () => refresh(client, cid) });
}

/** Pause / resume the sending of one connection (GPTWEB-34). */
export function useClassificationPause(cid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({ mutationFn: (pause: boolean) => (pause ? api.pauseClassification(cid) : api.resumeClassification(cid)), onSuccess: () => refresh(client, cid) });
}

/** Actual vs estimated tokens, cost and cache hit rate; refreshed while the tab is open and work is going on. */
export function useClassificationUsage(cid: string, enabled: boolean, busy: boolean) {
  const { api, pollIntervalMs } = useEnv();
  return useQuery({
    queryKey: [...classificationKey(cid), "usage"],
    queryFn: () => api.classificationUsage(cid),
    enabled,
    staleTime: 0,
    refetchInterval: busy ? pollIntervalMs : false,
  });
}

/** One object's recommendation and decision; polls while a result or re-analysis is awaited. */
export function useObjectClassification(cid: string, oid: string) {
  const { api, pollIntervalMs } = useEnv();
  return useQuery({
    queryKey: [...classificationKey(cid), "object", oid],
    queryFn: () => api.objectClassification(cid, oid),
    staleTime: 0,
    refetchInterval: (query: { state: { data?: ObjectClassificationDto } }) => {
      const d = query.state.data;
      return d !== undefined && d.enabled && (d.recommendation?.requestedStage != null || d.recommendation?.status === "pending") ? pollIntervalMs : false;
    },
  });
}

export function useClassificationList(cid: string, f: ClassificationFilters) {
  const { api } = useEnv();
  return useInfiniteQuery({
    queryKey: [...classificationKey(cid), "list", f.status ?? null, f.business ?? null, f.role ?? null, f.decision ?? null],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api.classifications(cid, { ...f, limit: CLASSIFICATION_PAGE_SIZE, ...(pageParam ? { cursor: pageParam } : {}) }),
    getNextPageParam: (last) => last.nextCursor,
  });
}

export function useRequestClassification(cid: string, oid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (stage: ClassificationStage) => api.requestClassification(cid, oid, { stage }),
    onSuccess: () => refresh(client, cid),
  });
}

/** Decides one object. A decision adds overlay tags, so tag/overlay data is refreshed too. */
export function useDecideClassification(cid: string, oid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: ClassificationDecisionWriteDto) => api.decideClassification(cid, oid, body),
    onSettled: () => {
      refresh(client, cid);
      refreshOverlayData(client, cid);
    },
  });
}

/** Per-object decision for the bulk accept: the caller handles each result itself. */
export function useDecideAny(cid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return {
    decide: (oid: string, body: ClassificationDecisionWriteDto) => api.decideClassification(cid, oid, body),
    done: () => {
      refresh(client, cid);
      refreshOverlayData(client, cid);
    },
  };
}
