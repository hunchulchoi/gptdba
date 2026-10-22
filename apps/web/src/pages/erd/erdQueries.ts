import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DiagramDefinition, DiagramLayout, GraphQueryDto, LayoutPatch } from "@gptdba/core";
import type { DiagramDto } from "@gptdba/core";
import { useEnv } from "../../context";

export type DiagramScope = "own" | "shared" | "all";

// Every key starts with the connection id: switching connection can never read another connection's diagram or graph.
export const diagramsKey = (cid: string, scope?: DiagramScope) => (scope ? ["conn", cid, "diagrams", scope] : ["conn", cid, "diagrams"]);
export const diagramKey = (cid: string, did: string) => ["conn", cid, "diagram", did];

export const graphQueryOf = (d: Pick<DiagramDefinition, "objectIds" | "expandDepth" | "expandDirection" | "maxNodes" | "includeDisconnected" | "edgeSources">): GraphQueryDto => ({
  objectIds: d.objectIds,
  expandDepth: d.expandDepth,
  expandDirection: d.expandDirection,
  maxNodes: d.maxNodes,
  includeDisconnected: d.includeDisconnected,
  edgeSources: d.edgeSources,
});

export function useDiagrams(cid: string, scope: DiagramScope, enabled = true) {
  const { api } = useEnv();
  return useQuery({ queryKey: diagramsKey(cid, scope), enabled, queryFn: () => api.diagrams(cid, scope) });
}

export function useDiagram(cid: string, did: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useQuery({
    queryKey: diagramKey(cid, did),
    // Monotonic: a read that was answered before a later save never replaces the newer cached definition.
    queryFn: async () => {
      const fresh = await api.diagram(cid, did);
      const cached = client.getQueryData<DiagramDto>(diagramKey(cid, did));
      return cached && cached.version > fresh.version ? cached : fresh;
    },
  });
}

/** Graph of a saved diagram; refetched when its definition changes, the old graph stays on screen meanwhile. */
export function useDiagramGraph(cid: string, did: string, def: DiagramDto | undefined, col: string | undefined) {
  const { api } = useEnv();
  const signature = def ? JSON.stringify(graphQueryOf(def)) : "";
  return useQuery({
    queryKey: ["conn", cid, "data", col ?? null, "diagram-graph", did, signature],
    enabled: def !== undefined,
    placeholderData: keepPreviousData,
    queryFn: () => api.diagramGraph(cid, did, col),
  });
}

export function useAroundGraph(cid: string, query: GraphQueryDto | undefined, col: string | undefined) {
  const { api } = useEnv();
  return useQuery({
    queryKey: ["conn", cid, "data", col ?? null, "around-graph", query ? JSON.stringify(query) : ""],
    enabled: query !== undefined,
    placeholderData: keepPreviousData,
    queryFn: () => api.graph(cid, query as GraphQueryDto, col),
  });
}

export function useCreateDiagram(cid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (body: Partial<DiagramDefinition> & { name: string }) => api.createDiagram(cid, body),
    onSuccess: (dto) => {
      client.setQueryData(diagramKey(cid, dto.id), dto);
      void client.invalidateQueries({ queryKey: diagramsKey(cid) });
    },
  });
}

export function useDeleteDiagram(cid: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({
    mutationFn: (did: string) => api.deleteDiagram(cid, did),
    onSuccess: (_void, did) => {
      client.removeQueries({ queryKey: diagramKey(cid, did) });
      void client.invalidateQueries({ queryKey: diagramsKey(cid) });
    },
  });
}

/** PUT with the version currently cached (so quick successive edits do not conflict with themselves). */
export function useUpdateDiagram(cid: string, did: string) {
  const { api } = useEnv();
  const client = useQueryClient();
  return useMutation({
    // Serialized per diagram; the version is read when this edit's turn comes, after earlier edits updated the cache.
    mutationFn: (change: DefinitionChange) => {
      const key = `${cid}/${did}`;
      const run = async () => {
        // No read may land between taking the version and saving.
        await client.cancelQueries({ queryKey: diagramKey(cid, did) });
        const current = client.getQueryData<DiagramDto>(diagramKey(cid, did));
        if (!current) {
          throw new Error("diagram not loaded");
        }
        const patch = typeof change === "function" ? change(current) : change;
        if (patch === null) {
          return current;
        }
        const dto = await api.updateDiagram(cid, did, { patch, expectedVersion: current.version });
        client.setQueryData(diagramKey(cid, did), dto);
        return dto;
      };
      const result = (editChains.get(key) ?? Promise.resolve()).then(run, run);
      const tail = result.then(() => undefined, () => undefined);
      editChains.set(key, tail);
      void tail.then(() => editChains.get(key) === tail && editChains.delete(key));
      return result;
    },
    onSuccess: (dto) => {
      client.setQueryData(diagramKey(cid, did), dto);
      void client.invalidateQueries({ queryKey: diagramsKey(cid) });
    },
  });
}

/** A fixed patch, or a function that derives the patch from the latest definition when the edit runs (null = nothing to do). */
export type DefinitionChange = Partial<DiagramDefinition> | ((current: DiagramDto) => Partial<DiagramDefinition> | null);

const editChains = new Map<string, Promise<void>>();

export function mergeLayout(layout: DiagramLayout, patch: LayoutPatch): DiagramLayout {
  const merge = <T,>(current: Record<string, T>, delta: Record<string, T | null> | undefined) => {
    const next = { ...current };
    for (const [k, v] of Object.entries(delta ?? {})) {
      if (v === null) {
        delete next[k];
      } else {
        next[k] = v;
      }
    }
    return next;
  };
  return { positions: merge(layout.positions, patch.positions), viewport: patch.viewport === undefined ? layout.viewport : patch.viewport, expanded: merge(layout.expanded, patch.expanded) };
}
