import React, { useMemo, useState } from "react";
import { Background, Controls, PanOnScrollMode, ReactFlow, ReactFlowProvider, useEdgesState, useNodesState } from "@xyflow/react";
import { ErdPresentationModel } from "../../core/erdPresentationModel";
import { filterInactiveErdFlowModel, toErdFlowModel } from "./erdFlowModel";
import { ErdTableNode } from "./ErdTableNode";

const nodeTypes = { table: ErdTableNode };

interface VsCodeApi {
  postMessage(message: unknown): void;
}

interface ErdViewState {
  title: string;
  depth: 1 | 2;
  tableCountText: string;
  relationshipCountText: string;
  toolbarMode: "default" | "tag";
}

export function ErdApp({ model, view, vscode }: { model: unknown; view: ErdViewState; vscode?: VsCodeApi }) {
  const erdModel = model as ErdPresentationModel;
  const flow = useMemo(() => toErdFlowModel(erdModel), [erdModel]);
  const [nodes, , onNodesChange] = useNodesState(flow.nodes);
  const [edges, , onEdgesChange] = useEdgesState(flow.edges);
  const [hideInactiveTables, setHideInactiveTables] = useState(false);
  const visibleFlow = useMemo(
    () => hideInactiveTables ? filterInactiveErdFlowModel({ nodes, edges }) : { nodes, edges },
    [hideInactiveTables, nodes, edges],
  );

  function post(type: string, tableId = erdModel.centerTableId, depth?: 1 | 2) {
    vscode?.postMessage({ type, tableId, depth });
  }

  return (
    <main className="erd-page">
      <header className="erd-toolbar">
        <div>
          <h1>{view.title}</h1>
          <div className="erd-meta">
            <span>{view.tableCountText}</span>
            <span>{view.relationshipCountText}</span>
          </div>
        </div>
        {view.toolbarMode === "tag" ? (
          <div className="erd-actions">
            <button className={hideInactiveTables ? "active" : ""} type="button" onClick={() => setHideInactiveTables((value) => !value)}>
              {hideInactiveTables ? "미사용 표시" : "미사용 제외"}
            </button>
          </div>
        ) : (
          <div className="erd-actions">
            <button className={view.depth === 1 ? "active" : ""} type="button" onClick={() => post("changeDepth", erdModel.centerTableId, 1)}>
              1-hop
            </button>
            <button className={view.depth === 2 ? "active" : ""} type="button" onClick={() => post("changeDepth", erdModel.centerTableId, 2)}>
              2-hop
            </button>
            <button type="button" onClick={() => post("addTableNote")}>Note</button>
            <button type="button" onClick={() => post("editTableMetadata")}>Metadata</button>
            <button type="button" onClick={() => post("addSemanticRelation")}>Relation</button>
          </div>
        )}
      </header>
      <section className="erd-flow" aria-label={`ERD around ${erdModel.centerTableName}`}>
        <ReactFlowProvider>
          <ReactFlow
            nodes={visibleFlow.nodes}
            edges={visibleFlow.edges}
            nodeTypes={nodeTypes}
            fitView
            minZoom={0.25}
            maxZoom={2}
            zoomOnScroll={false}
            zoomActivationKeyCode={["Meta", "Control"]}
            panOnScroll
            panOnScrollMode={PanOnScrollMode.Free}
            nodesDraggable
            nodesConnectable={false}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onNodeDragStop={(_event, node) => vscode?.postMessage({
              type: "saveErdNodePosition",
              tableId: node.id,
              position: node.position,
            })}
          >
            <Background />
            <Controls showInteractive={false} />
          </ReactFlow>
        </ReactFlowProvider>
      </section>
    </main>
  );
}
