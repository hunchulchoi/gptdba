import { useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { Loading, QueryError } from "../../components/QueryError";
import { messages } from "../../i18n/messages";
import { tabPath } from "../../lib/tabs";
import { urls } from "../../lib/urls";
import { useCollectionParam, useMe, useRegisterTab } from "../../queries";
import { useRouteIds } from "../../routeIds";
import { ErdWorkspace, type Depth, type Direction } from "./ErdWorkspace";
import { NameForm } from "./NameForm";
import { useAroundGraph, useCreateDiagram } from "./erdQueries";

const DEFAULT_MAX_NODES = 80;
type EdgeSource = "explicit" | "semantic" | "dependency";
const edgeSources = (dependencies: boolean): EdgeSource[] => (dependencies ? ["explicit", "semantic", "dependency"] : ["explicit", "semantic"]);

export function parseDepth(raw: string | null): Depth {
  return raw === "0" ? 0 : raw === "2" ? 2 : 1;
}

/** `/c/:cid/erd?around=<oid>&depth=1|2`: an ad-hoc view, not stored anywhere; the URL is the whole state. */
export function AroundPage() {
  const { cid = "" } = useRouteIds();
  const [params] = useSearchParams();
  const location = useLocation();
  const oid = params.get("around");
  if (!oid) {
    return <p role="alert" className="state state-error">{messages.erdNoAround}</p>;
  }
  // The depth is a view parameter (not part of the tab identity), the object is.
  return <AroundScreen key={tabPath(location.pathname + location.search)} cid={cid} oid={oid} depth={parseDepth(params.get("depth"))} path={tabPath(location.pathname + location.search)} />;
}

function AroundScreen({ cid, oid, depth, path }: { cid: string; oid: string; depth: Depth; path: string }) {
  const navigate = useNavigate();
  const col = useCollectionParam();
  const userId = useMe().data?.user.id ?? "";
  // Depth, direction and "show disconnected" are view parameters of the URL, so tab links and reloads restore them.
  const [params] = useSearchParams();
  const rawDir = params.get("dir");
  const direction: Direction = rawDir === "in" || rawDir === "out" ? rawDir : "both";
  const disconnected = params.get("disc") !== "0";
  const dependencies = params.get("dep") === "1";
  const [saving, setSaving] = useState(false);
  const [prompt, setPrompt] = useState(false);
  const create = useCreateDiagram(cid);
  const graph = useAroundGraph(cid, { objectIds: [oid], expandDepth: depth, expandDirection: direction, maxNodes: DEFAULT_MAX_NODES, includeDisconnected: disconnected, edgeSources: edgeSources(dependencies) }, col);
  const seed = graph.data?.nodes.find((n) => n.id === oid);
  useRegisterTab(seed ? messages.erdTabTitle(seed.name) : undefined);

  const go = (d: Depth, dir: Direction = direction, disc: boolean = disconnected, dep: boolean = dependencies) => navigate(urls.erd(cid, oid, d, col, { dir, disc, dep }));
  const setDirection = (dir: Direction) => go(depth, dir, disconnected);
  const setDisconnected = (disc: boolean) => go(depth, direction, disc);
  const setDependencies = (dep: boolean) => go(depth, direction, disconnected, dep);
  const save = (name: string) =>
    create.mutate(
      { name, objectIds: [oid], expandDepth: depth, expandDirection: direction, includeDisconnected: disconnected, maxNodes: DEFAULT_MAX_NODES, edgeSources: edgeSources(dependencies), visibility: "private" },
      { onSuccess: (dto) => navigate(urls.diagram(cid, dto.id, col)) },
    );

  if (graph.isPending) {
    return <Loading />;
  }
  if (graph.isError) {
    return <QueryError error={graph.error} onRetry={() => void graph.refetch()} />;
  }
  return (
    <section className="erd-page">
      <h1>{seed ? messages.erdTabTitle(seed.name) : messages.erdTitle}</h1>
      <ErdWorkspace
        cid={cid}
        col={col}
        userId={userId}
        statePath={path}
        graph={graph.data}
        initialLayout={{ positions: {}, viewport: null, expanded: {} }}
        editable={false}
        maxNodes={DEFAULT_MAX_NODES}
        depth={depth}
        direction={direction}
        includeDisconnected={disconnected}
        controlsDisabled={false}
        onDepth={(d) => go(d)}
        onDirection={setDirection}
        onDisconnected={setDisconnected}
        dependencies={dependencies}
        onDependencies={setDependencies}
        onAddNeighbours={() => {
          setPrompt(true);
          setSaving(true);
        }}
      >
        <p className="erd-readonly" role="status">
          {messages.erdAroundReadOnly}
        </p>
        <div className="erd-save">
          {prompt ? (
            <p role="status" className="muted">
              {messages.erdSaveToAdd}
            </p>
          ) : null}
          {saving ? (
            <NameForm initial={messages.erdDefaultName(seed?.name ?? "")} submitLabel={messages.save} busy={create.isPending} onSubmit={save} onCancel={() => { setSaving(false); setPrompt(false); }} />
          ) : (
            <button type="button" onClick={() => setSaving(true)}>
              {messages.erdSaveAsDiagram}
            </button>
          )}
          {create.isError ? (
            <p role="alert" className="state state-error">
              {messages.erdSaveFailed}
            </p>
          ) : null}
        </div>
      </ErdWorkspace>
    </section>
  );
}
