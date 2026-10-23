import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import type { DiagramDefinition, LayoutPatch } from "@gptdba/core";
import { ApiRequestError } from "../../api/http";
import { Loading, QueryError } from "../../components/QueryError";
import { useEnv } from "../../context";
import { messages } from "../../i18n/messages";
import { tabPath } from "../../lib/tabs";
import { urls } from "../../lib/urls";
import { useCollectionParam, useMe, useRegisterTab } from "../../queries";
import { useRouteIds } from "../../routeIds";
import { ErdWorkspace, type Depth, type Direction } from "./ErdWorkspace";
import { ObjectSearchAdd } from "./ObjectSearchAdd";
import { layoutQueue } from "./layoutQueue";
import { diagramKey, graphQueryOf, mergeLayout, useCreateDiagram, useDiagram, useDiagramGraph, useUpdateDiagram, type DefinitionChange } from "./erdQueries";
import type { DiagramDto } from "@gptdba/core";

/** `/c/:cid/d/:did`. Keyed by the tab path so a different diagram never reuses this one's state. */
export function DiagramPage() {
  const { cid = "", did = "" } = useRouteIds();
  const location = useLocation();
  const path = tabPath(location.pathname + location.search);
  return <DiagramScreen key={path} cid={cid} did={did} path={path} />;
}

function DiagramScreen({ cid, did, path }: { cid: string; did: string; path: string }) {
  const { api } = useEnv();
  const client = useQueryClient();
  const navigate = useNavigate();
  const col = useCollectionParam();
  const userId = useMe().data?.user.id ?? "";
  const diagram = useDiagram(cid, did);
  const def = diagram.data;
  const graph = useDiagramGraph(cid, did, def, col);
  useRegisterTab(def?.name);
  const update = useUpdateDiagram(cid, did);
  const create = useCreateDiagram(cid);
  const [conflict, setConflict] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);

  const change = useCallback(
    (patch: DefinitionChange) => {
      setFailure(null);
      setHint(null);
      update.mutate(patch, {
        onError: (error) => {
          if (error instanceof ApiRequestError && error.status === 409) {
            setConflict(true);
          } else {
            setFailure(messages.erdSaveFailed);
          }
        },
      });
    },
    [update],
  );

  const persistLayout = useCallback(
    (patch: LayoutPatch) =>
      layoutQueue.enqueue(`${cid}/${did}`, patch, (p) =>
        api.patchLayout(cid, did, p).then(
          () => client.setQueryData<DiagramDto>(diagramKey(cid, did), (d) => (d ? { ...d, layout: mergeLayout(d.layout, p) } : d)),
          () => setFailure(messages.erdLayoutSaveFailed),
        ),
      ),
    [api, client, cid, did],
  );

  if (diagram.isPending) {
    return <Loading />;
  }
  if (diagram.isError || !def) {
    return <QueryError error={diagram.error} notFound={messages.erdDiagramNotFound} onRetry={() => void diagram.refetch()} />;
  }
  const editable = def.isOwner;
  const reload = () => {
    setConflict(false);
    void client.invalidateQueries({ queryKey: diagramKey(cid, did) });
  };

  const addNeighbours = async (nodeId: string) => {
    if (!editable) {
      setHint(messages.erdReadOnly);
      return;
    }
    try {
      const res = await api.graph(cid, { ...graphQueryOf(def), objectIds: [nodeId], expandDepth: 1, expandDirection: "both", includeDisconnected: true }, col);
      const ids = res.nodes.map((n) => n.id);
      const addable = (current: DiagramDto) => ids.filter((id) => !current.objectIds.includes(id));
      if (addable(client.getQueryData<DiagramDto>(diagramKey(cid, did)) ?? def).length === 0) {
        setHint(messages.erdNoNeighbours);
        return;
      }
      change((current) => (addable(current).length === 0 ? null : { objectIds: [...current.objectIds, ...addable(current)] }));
    } catch {
      setFailure(messages.erdLoadNeighboursFailed);
    }
  };

  const duplicate = () =>
    create.mutate(
      { name: messages.erdCopyName(def.name), objectIds: def.objectIds, includeDisconnected: def.includeDisconnected, expandDepth: def.expandDepth, expandDirection: def.expandDirection, maxNodes: def.maxNodes, edgeSources: def.edgeSources, visibility: "private" },
      { onSuccess: (dto) => navigate(urls.diagram(cid, dto.id)) },
    );

  const addObject = (id: string) => {
    change((current) => (current.objectIds.includes(id) ? null : { objectIds: [...current.objectIds, id] }));
  };

  return (
    <section className="erd-page">
      <h1>{def.name}</h1>
      {graph.isPending ? (
        <Loading />
      ) : graph.isError ? (
        <QueryError error={graph.error} onRetry={() => void graph.refetch()} />
      ) : (
        <ErdWorkspace
          key={path}
          cid={cid}
          col={col}
          userId={userId}
          statePath={path}
          graph={graph.data}
          initialLayout={def.layout}
          editable={editable}
          persistLayout={persistLayout}
          maxNodes={def.maxNodes}
          depth={def.expandDepth}
          direction={def.expandDirection}
          includeDisconnected={def.includeDisconnected}
          controlsDisabled={!editable}
          onDepth={(d: Depth) => change({ expandDepth: d })}
          onDirection={(d: Direction) => change({ expandDirection: d })}
          onDisconnected={(v) => change({ includeDisconnected: v })}
          dependencies={def.edgeSources.includes("dependency")}
          onDependencies={(on) =>
            change((current) => {
              const rest = current.edgeSources.filter((s) => s !== "dependency");
              return { edgeSources: on ? [...rest, "dependency"] : rest };
            })
          }
          onAddNeighbours={(id) => void addNeighbours(id)}
          {...(editable ? { onRemove: (ids: string[]) => change((current) => ({ objectIds: current.objectIds.filter((id) => !ids.includes(id)) })) } : {})}
        >
          {conflict ? (
            <div role="alert" className="erd-warning">
              {messages.erdConflict}{" "}
              <button type="button" onClick={reload}>
                {messages.erdReload}
              </button>
            </div>
          ) : null}
          {failure ? (
            <p role="alert" className="state state-error">
              {failure}
            </p>
          ) : null}
          {hint ? (
            <p role="status" className="muted">
              {hint}
            </p>
          ) : null}
          {editable ? (
            <ObjectSearchAdd cid={cid} onAdd={addObject} inDiagram={def.objectIds} />
          ) : (
            <p className="erd-readonly" role="status">
              {messages.erdReadOnly}{" "}
              <button type="button" onClick={duplicate} disabled={create.isPending}>
                {messages.erdDuplicate}
              </button>
            </p>
          )}
        </ErdWorkspace>
      )}
    </section>
  );
}
