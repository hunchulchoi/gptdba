import { Background, Controls, MarkerType, Position, ReactFlow, ReactFlowProvider, useReactFlow, type Edge, type NodeChange } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import type { DiagramLayout, GraphEdgeDto, GraphNodeDto, GraphResponseDto, LayoutPatch } from "@gptdba/core";
import { useEnv, useTabs } from "../../context";
import { dependencyMessages, kindLabels, messages } from "../../i18n/messages";
import { layoutWithFixed, nodeSize, type Positions } from "../../lib/erdLayout";
import { loadErdState, saveErdState, type ErdViewState } from "../../lib/erdState";
import { urls } from "../../lib/urls";
import { useCanEdit } from "../../overlayQueries";
import { ErdNode, type ErdFlowNode } from "./ErdNode";
import { useLayoutSaver } from "./useLayoutSaver";

const nodeTypes = { erd: ErdNode };

export type Depth = 0 | 1 | 2;
export type Direction = "both" | "in" | "out";
type EdgeKind = GraphEdgeDto["kind"];
const EDGE_KINDS: { kind: EdgeKind; label: string }[] = [
  { kind: "fk", label: messages.erdEdgeFk },
  { kind: "virtual_fk", label: messages.erdEdgeVirtualFk },
  { kind: "semantic", label: messages.erdEdgeSemantic },
  { kind: "dependency", label: dependencyMessages.erdLegend },
];
const DASH: Record<EdgeKind, string | undefined> = { fk: undefined, virtual_fk: "7 4", semantic: "2 4", inferred: "1 3", dependency: "10 3 2 3" };

export interface WorkspaceProps {
  cid: string;
  col: string | undefined;
  userId: string;
  /** Canonical tab path: identity of this view's stored state. */
  statePath: string;
  graph: GraphResponseDto;
  initialLayout: DiagramLayout;
  /** Saved diagram owned by the viewer: layout is saved on the server and the definition can be changed. */
  editable: boolean;
  persistLayout?: (patch: LayoutPatch) => unknown;
  maxNodes: number;
  depth: Depth;
  direction: Direction;
  includeDisconnected: boolean;
  /** Definition controls (depth/direction/disconnected) are disabled, e.g. for a shared diagram of someone else. */
  controlsDisabled: boolean;
  onDepth: (d: Depth) => void;
  onDirection: (d: Direction) => void;
  onDisconnected: (v: boolean) => void;
  /** Dependency edges (GPTWEB-25) are drawn; off by default. */
  dependencies: boolean;
  onDependencies: (v: boolean) => void;
  onAddNeighbours: (nodeId: string) => void;
  /** Remove objects from the definition (owner only). */
  onRemove?: (ids: string[]) => void;
  /** Shown above the canvas (read-only note, errors, search box, ...). */
  children?: ReactNode;
}

/** One ERD view. Remounted per tab (`key` = tab path) so no state can leak from another view. */
export function ErdWorkspace(props: WorkspaceProps) {
  return (
    <ReactFlowProvider>
      <Inner {...props} />
    </ReactFlowProvider>
  );
}

function edgeLabel(e: GraphEdgeDto): string | undefined {
  if (e.label) {
    return e.label;
  }
  return e.sourceColumns.length > 0 ? `${e.sourceColumns.join(", ")} → ${e.targetColumns.join(", ")}` : undefined;
}

function Inner(props: WorkspaceProps) {
  const { cid, col, userId, statePath, graph, initialLayout, editable } = props;
  const { erd } = useEnv();
  const { fitView, getViewport } = useReactFlow();

  // ── per-view state, restored from this view's own session entry ──
  const initial = useMemo<ErdViewState>(() => loadErdState(userId, statePath), [userId, statePath]);
  const [selected, setSelected] = useState<string | null>(initial.selected ?? null);
  const [hidden, setHidden] = useState<string[]>(initial.hiddenEdgeKinds ?? []);
  const [positions, setPositions] = useState<Positions>(() => ({ ...initialLayout.positions, ...initial.positions }));
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => ({ ...initialLayout.expanded, ...initial.expanded }));
  const [auto, setAuto] = useState<Positions>({});
  const [measured, setMeasured] = useState<Record<string, { width: number; height: number }>>({});
  const startViewport = useMemo(() => initial.viewport ?? initialLayout.viewport ?? null, [initial, initialLayout]);
  const [viewport, setViewport] = useState(startViewport);
  const [everReady, setEverReady] = useState(false);

  const live = useRef({ selected, hidden, positions, expanded, viewport, auto });
  live.current = { selected, hidden, positions, expanded, viewport, auto };
  const flushSession = useCallback(() => {
    const s = live.current;
    // Auto-placed positions are remembered too (GPTWEB-12): otherwise every node nobody dragged is laid out again, and
    // lands somewhere else, each time the tab is reopened. Stored (dragged) positions win over auto ones.
    saveErdState(userId, statePath, { selected: s.selected, hiddenEdgeKinds: s.hidden, positions: { ...s.auto, ...s.positions }, expanded: s.expanded, ...(s.viewport ? { viewport: s.viewport } : {}) });
  }, [userId, statePath]);
  useEffect(() => flushSession(), [selected, hidden, expanded, positions, auto, viewport, flushSession]);
  // Last write when leaving, unless the tab was closed meanwhile (its entry is being dropped).
  const { tabs } = useTabs();
  const tabOpen = useRef(true);
  tabOpen.current = tabs.some((t) => t.path === statePath);
  useEffect(() => () => { if (tabOpen.current) flushSession(); }, [flushSession]);

  const queue = useLayoutSaver(editable ? props.persistLayout : undefined, erd.saveDebounceMs);

  // ── auto layout for nodes without a stored position (stored ones stay where they are) ──
  const missing = graph.nodes.filter((n) => !positions[n.id] && !auto[n.id]).map((n) => n.id);
  const missingKey = missing.join("\u0000");
  const sizeOf = useCallback((n: GraphNodeDto) => nodeSize(n.columns.length, expanded[n.id] === true), [expanded]);
  const autoRef = useRef(auto);
  autoRef.current = auto;
  const positionsRef = useRef(positions);
  positionsRef.current = positions;
  const graphRef = useRef(graph);
  graphRef.current = graph;
  const sizeRef = useRef(sizeOf);
  sizeRef.current = sizeOf;
  useEffect(() => {
    if (missingKey === "") {
      setEverReady(true);
      return;
    }
    let cancelled = false;
    const g = graphRef.current;
    const wanted = new Set(missingKey.split("\u0000"));
    const grid = (): Positions => Object.fromEntries([...wanted].map((id, i) => [id, { x: (i % 4) * 300, y: Math.floor(i / 4) * 260 }]));
    const sizes = g.nodes.map((n) => ({ id: n.id, ...sizeRef.current(n) }));
    const edgesIn = g.edges.map((e) => ({ source: e.source, target: e.target }));
    // Everything that already has a place (stored or earlier auto layout) stays; only new nodes are placed, in free space.
    const settled: Positions = { ...autoRef.current, ...positionsRef.current };
    layoutWithFixed({ nodes: sizes, edges: edgesIn, fixed: settled, layout: erd.layout })
      .catch(grid)
      .then((result) => {
        if (!cancelled) {
          setAuto((prev) => ({ ...prev, ...Object.fromEntries([...wanted].map((id) => [id, result[id] ?? { x: 0, y: 0 }])) }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [missingKey, erd]);

  const toggle = useCallback(
    (id: string) => {
      setExpanded((prev) => {
        const next = !(prev[id] === true);
        queue({ expanded: { [id]: next } });
        return { ...prev, [id]: next };
      });
    },
    [queue],
  );

  const flowNodes = useMemo<ErdFlowNode[]>(
    () =>
      graph.nodes
        .filter((n) => positions[n.id] ?? auto[n.id])
        .map((n) => {
          const size = nodeSize(n.columns.length, expanded[n.id] === true);
          return {
            id: n.id,
            type: "erd" as const,
            position: positions[n.id] ?? auto[n.id],
            data: { node: n, expanded: expanded[n.id] === true, onToggle: toggle },
            className: n.seed ? "erd-seed" : "erd-expanded",
            selected: n.id === selected,
            initialWidth: size.width,
            initialHeight: size.height,
            ...(measured[n.id] ? { measured: measured[n.id] } : {}),
            handles: [
              { id: null, type: "target" as const, position: Position.Left, x: 0, y: size.height / 2, width: 1, height: 1 },
              { id: null, type: "source" as const, position: Position.Right, x: size.width, y: size.height / 2, width: 1, height: 1 },
            ],
          };
        }),
    [graph.nodes, positions, auto, expanded, selected, measured, toggle],
  );

  const flowEdges = useMemo<Edge[]>(
    () =>
      graph.edges
        .filter((e) => !hidden.includes(e.kind))
        .map((e) => ({
          id: e.id,
          source: e.source,
          target: e.target,
          className: `erd-edge-${e.kind}`,
          label: edgeLabel(e),
          style: { strokeDasharray: DASH[e.kind] },
          markerEnd: { type: MarkerType.ArrowClosed },
        })),
    [graph.edges, hidden],
  );

  const onNodesChange = useCallback((changes: NodeChange[]) => {
    for (const change of changes) {
      if (change.type === "position" && change.position) {
        const { id, position } = change;
        setPositions((prev) => ({ ...prev, [id]: position }));
      } else if (change.type === "dimensions" && change.dimensions) {
        const { id, dimensions } = change;
        setMeasured((prev) => (prev[id]?.width === dimensions.width && prev[id]?.height === dimensions.height ? prev : { ...prev, [id]: dimensions }));
      }
    }
  }, []);

  // Programmatic fits have no move event, so the resulting viewport is read back and remembered here.
  const fit = async () => {
    if (await fitView({ duration: 200 })) {
      const vp = getViewport();
      setViewport(vp);
      queue({ viewport: vp });
    }
  };

  const relayout = async () => {
    const g = graph;
    let result: Positions;
    try {
      result = await erd.layout({ nodes: g.nodes.map((n) => ({ id: n.id, ...sizeOf(n) })), edges: g.edges.map((e) => ({ source: e.source, target: e.target })) });
    } catch {
      return;
    }
    const next = Object.fromEntries(g.nodes.map((n) => [n.id, result[n.id] ?? { x: 0, y: 0 }]));
    setPositions((prev) => ({ ...prev, ...next }));
    queue({ positions: next });
    setTimeout(() => void fit(), 0);
  };

  const selectedNode = graph.nodes.find((n) => n.id === selected);
  const viewportAttr = viewport ? `${viewport.x},${viewport.y},${viewport.zoom}` : "fit";

  return (
    <div className="erd">
      {props.children}
      <div className="erd-toolbar" role="toolbar" aria-label={messages.erdToolbar}>
        <span className="erd-tool-group" role="group" aria-label={messages.erdDepth}>
          <span className="muted">{messages.erdDepth}</span>
          {([0, 1, 2] as const).map((d) => (
            <button key={d} type="button" aria-label={messages.erdDepthN(d)} aria-pressed={props.depth === d} className={props.depth === d ? "chip active" : "chip"} disabled={props.controlsDisabled} onClick={() => props.depth !== d && props.onDepth(d)}>
              {d}
            </button>
          ))}
        </span>
        <label>
          <span className="muted">{messages.erdDirection} </span>
          <select aria-label={messages.erdDirection} value={props.direction} disabled={props.controlsDisabled} onChange={(e) => props.onDirection(e.target.value as Direction)}>
            <option value="both">{messages.erdDirBoth}</option>
            <option value="out">{messages.erdDirOut}</option>
            <option value="in">{messages.erdDirIn}</option>
          </select>
        </label>
        <label>
          <input type="checkbox" checked={props.includeDisconnected} disabled={props.controlsDisabled} onChange={(e) => props.onDisconnected(e.target.checked)} /> {messages.erdShowDisconnected}
        </label>
        <label>
          <input type="checkbox" checked={props.dependencies} disabled={props.controlsDisabled} onChange={(e) => props.onDependencies(e.target.checked)} /> {dependencyMessages.erdEdge}
        </label>
        <button type="button" onClick={() => void relayout()}>
          {messages.erdRelayout}
        </button>
        <button type="button" onClick={() => void fit()}>
          {messages.erdFit}
        </button>
        <span className="erd-tool-group" role="group" aria-label={messages.erdLegend}>
          {EDGE_KINDS.filter(({ kind }) => kind !== "dependency" || props.dependencies).map(({ kind, label }) => (
            <label key={kind} className="erd-legend-item">
              <input type="checkbox" checked={!hidden.includes(kind)} onChange={(e) => setHidden((h) => (e.target.checked ? h.filter((k) => k !== kind) : [...h, kind]))} />
              <svg width="28" height="8" aria-hidden="true">
                <line x1="0" y1="4" x2="28" y2="4" stroke="currentColor" strokeWidth="2" strokeDasharray={DASH[kind]} />
              </svg>
              {label}
            </label>
          ))}
        </span>
      </div>

      {graph.truncated ? (
        <p role="alert" className="erd-warning">
          {messages.erdTruncated(props.maxNodes)}
        </p>
      ) : null}
      {graph.missingObjectIds.length > 0 ? (
        <div role="alert" className="erd-warning">
          <p>{messages.erdMissing(graph.missingObjectIds.length)}</p>
          <ul className="plain">
            {graph.missingObjectIds.map((id) => (
              <li key={id}>
                <code>{id}</code>
              </li>
            ))}
          </ul>
          {props.onRemove ? (
            <button type="button" onClick={() => props.onRemove?.(graph.missingObjectIds)}>
              {messages.erdRemoveFromDefinition}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="erd-body">
        <div className="erd-canvas" data-testid="erd-canvas" data-viewport={viewportAttr}>
          {everReady ? (
            <ReactFlow
              nodes={flowNodes}
              edges={flowEdges}
              nodeTypes={nodeTypes}
              onNodesChange={onNodesChange}
              nodesConnectable={false}
              elementsSelectable
              selectNodesOnDrag={false}
              zoomOnDoubleClick={false}
              deleteKeyCode={null}
              minZoom={0.1}
              maxZoom={2}
              {...(startViewport ? { defaultViewport: startViewport } : { fitView: true })}
              onNodeClick={(_, node) => setSelected(node.id)}
              onPaneClick={() => setSelected(null)}
              onNodeDoubleClick={(_, node) => props.onAddNeighbours(node.id)}
              onNodeDragStop={(_, node) => {
                queue({ positions: { [node.id]: { x: node.position.x, y: node.position.y } } });
                flushSession();
              }}
              onMoveEnd={(event, vp) => {
                // Programmatic moves (fit view) have no event; only the user's own pan/zoom is remembered.
                if (event) {
                  setViewport(vp);
                  queue({ viewport: vp });
                }
              }}
            >
              <Background />
              <Controls showInteractive={false} />
            </ReactFlow>
          ) : (
            <p className="state muted">{messages.erdLayouting}</p>
          )}
        </div>
        {selectedNode ? <NodePanel cid={cid} col={col} node={selectedNode} graph={graph} editable={props.onRemove !== undefined} onAddNeighbours={props.onAddNeighbours} onRemove={props.onRemove} onClose={() => setSelected(null)} /> : null}
      </div>
    </div>
  );
}

function NodePanel({ cid, col, node, graph, editable, onAddNeighbours, onRemove, onClose }: { cid: string; col: string | undefined; node: GraphNodeDto; graph: GraphResponseDto; editable: boolean; onAddNeighbours: (id: string) => void; onRemove?: (ids: string[]) => void; onClose: () => void }) {
  const names = new Map(graph.nodes.map((n) => [n.id, n.name]));
  const related = graph.edges.filter((e) => e.source === node.id || e.target === node.id);
  const canEditRelations = useCanEdit(cid) && col === undefined && (node.kind === "table" || node.kind === "view");
  return (
    <aside className="erd-panel" aria-label={messages.erdPanel}>
      <div className="erd-panel-head">
        <h2>{node.name}</h2>
        <button type="button" className="tab-close" aria-label={messages.erdClosePanel} onClick={onClose}>
          ×
        </button>
      </div>
      <dl className="props">
        <dt>{messages.kind}</dt>
        <dd>{kindLabels[node.kind] ?? node.kind}</dd>
        <dt>{messages.schema}</dt>
        <dd>{node.schemaName}</dd>
        <dt>{messages.comment}</dt>
        <dd>{node.comment ?? <span className="muted">{messages.none}</span>}</dd>
        <dt>{messages.columns}</dt>
        <dd>{node.columns.length}</dd>
      </dl>
      {related.length > 0 ? (
        <>
          <h3>{messages.erdRelations}</h3>
          <ul>
            {related.map((e) => (
              <li key={e.id}>
                {e.source === node.id ? "→" : "←"} {names.get(e.source === node.id ? e.target : e.source) ?? ""} <span className="muted">({EDGE_KINDS.find((k) => k.kind === e.kind)?.label ?? e.kind})</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      <p>
        <Link to={urls.object(cid, node.id, col)}>{messages.erdOpenDetail}</Link>
        {canEditRelations ? (
          <>
            {" "}
            <Link to={urls.addRelation(cid, node.id)}>{messages.erdAddRelation}</Link>
          </>
        ) : null}
      </p>
      <p className="erd-panel-actions">
        <button type="button" onClick={() => onAddNeighbours(node.id)}>
          {messages.erdAddNeighbours}
        </button>
        {editable && node.seed ? (
          <button type="button" aria-label={messages.erdRemoveNode(node.name)} onClick={() => onRemove?.([node.id])}>
            {messages.erdRemoveFromDefinition}
          </button>
        ) : null}
      </p>
    </aside>
  );
}
