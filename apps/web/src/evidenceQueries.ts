import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEnv } from "./context";

// GPTWEB-32. Evidence belongs to the latest collection of the object: no collection id in the keys.
export const evidenceKey = (cid: string, oid: string) => ["conn", cid, "evidence", oid];

export function useEvidence(cid: string, oid: string) {
  const { api } = useEnv();
  return useQuery({ queryKey: evidenceKey(cid, oid), queryFn: () => api.evidence(cid, oid) });
}

/** Extracting reads the source database: only on a click, never retried on its own. */
export function useExtractEvidence(cid: string, oid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({
    mutationFn: () => api.extractEvidence(cid, oid),
    onSuccess: (data) => client.setQueryData(evidenceKey(cid, oid), data),
  });
}
