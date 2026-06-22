import React, { useMemo } from "react";
import { Background, Controls, ReactFlow, ReactFlowProvider } from "@xyflow/react";
import { ErdPresentationModel } from "../../core/erdPresentationModel";
import { toErdFlowModel } from "./erdFlowModel";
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
}

export function ErdApp({ model, view, vscode }: { model: unknown; view: ErdViewState; vscode?: VsCodeApi }) {
  const erdModel = model as ErdPresentationModel;
  const flow = useMemo(() => toErdFlowModel(erdModel), [erdModel]);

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
      </header>
      <section className="erd-flow" aria-label={`ERD around ${erdModel.centerTableName}`}>
        <ReactFlowProvider>
          <ReactFlow
            nodes={flow.nodes}
            edges={flow.edges}
            nodeTypes={nodeTypes}
            fitView
            minZoom={0.25}
            maxZoom={2}
            nodesDraggable
            onNodeDoubleClick={(_event, node) => post("navigateToTable", node.id)}
          >
            <Background />
            <Controls showInteractive={false} />
          </ReactFlow>
        </ReactFlowProvider>
      </section>
    </main>
  );
}
