import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEnv } from "./context";
import type { GlossaryKind } from "./api/endpoints";

// GPTWEB-28. The glossary is team-wide (not per connection); any change also changes naming results.
export const glossaryKey = ["glossary"] as const;

export function useGlossary() {
  const { api } = useEnv();
  return useQuery({ queryKey: glossaryKey, queryFn: () => api.glossary() });
}

function useRefreshAfterWrite() {
  const client = useQueryClient();
  return () => {
    void client.invalidateQueries({ queryKey: glossaryKey });
    void client.invalidateQueries({ predicate: (q) => q.queryKey[0] === "conn" && (q.queryKey[2] === "naming" || q.queryKey[2] === "object-naming") });
  };
}

export function useSaveGlossaryItem(kind: GlossaryKind) {
  const { api } = useEnv();
  const refresh = useRefreshAfterWrite();
  return useMutation({
    mutationFn: ({ id, body }: { id?: string; body: Record<string, unknown> }) => (id ? api.updateGlossaryItem(kind, id, body) : api.createGlossaryItem(kind, body)),
    onSettled: refresh,
  });
}

export function useDeleteGlossaryItem(kind: GlossaryKind) {
  const { api } = useEnv();
  const refresh = useRefreshAfterWrite();
  return useMutation({
    mutationFn: ({ id, version }: { id: string; version: number }) => api.deleteGlossaryItem(kind, id, version),
    onSettled: refresh,
  });
}

export function useImportGlossary() {
  const { api } = useEnv();
  const refresh = useRefreshAfterWrite();
  return useMutation({
    mutationFn: (v: { file: File; mode: "merge" | "replace"; dryRun: boolean; kind?: GlossaryKind }) => api.importGlossary(v.file, { mode: v.mode, dryRun: v.dryRun, kind: v.kind }),
    onSuccess: (_r, v) => {
      if (!v.dryRun) refresh();
    },
  });
}
