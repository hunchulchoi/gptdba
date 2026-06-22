import React, { memo } from "react";
import { Handle, NodeProps, Position } from "@xyflow/react";
import { ErdTableNodeData } from "./erdFlowModel";

export const ErdTableNode = memo(function ErdTableNode({ data }: NodeProps) {
  const nodeData = data as ErdTableNodeData;
  const node = nodeData.presentation;

  return (
    <section className={`erd-table-node${nodeData.center ? " center" : ""}${nodeData.muted ? " muted" : ""}`}>
      <Handle type="target" position={Position.Left} />
      <header className="erd-table-header">
        <span className="erd-table-icon" aria-hidden="true">▦</span>
        <span className="erd-table-name">{node.table.name}</span>
        {nodeData.muted ? <span className="erd-table-muted" title="Inactive table">⊗</span> : null}
      </header>
      {node.metadata?.comment ? <p className="erd-table-comment">{node.metadata.comment}</p> : null}
      {node.metadata?.tags?.length ? (
        <div className="erd-table-tags">{node.metadata.tags.map((tag) => <span key={tag}>{tag}</span>)}</div>
      ) : null}
      <div className="erd-column-list">
        {node.columns.map((column) => (
          <div className="erd-column-row" key={column.id}>
            <span className="erd-column-name">{column.name}</span>
            <span className="erd-column-type">{column.dataType}</span>
            {column.comment ? <span className="erd-column-comment">{column.comment}</span> : null}
            {node.columnMetadata.find((metadata) => metadata.columnId === column.id)?.personalInfo ? <span className="erd-security-label">PII</span> : null}
            {node.columnMetadata.find((metadata) => metadata.columnId === column.id)?.encrypted ? <span className="erd-security-label">ENC</span> : null}
          </div>
        ))}
      </div>
      {node.keyColumns.length ? (
        <div className="erd-key-columns">
          <h3>KEY COLUMNS</h3>
          {node.keyColumns.map((keyColumn) => (
            <div className="erd-column-row" key={keyColumn.column.id}>
              <span className="erd-key-role">{keyColumn.role}</span>
              <span className="erd-column-name">{keyColumn.column.name}</span>
              <span className="erd-column-type">{keyColumn.column.dataType}</span>
              {keyColumn.column.comment ? <span className="erd-column-comment">{keyColumn.column.comment}</span> : null}
            </div>
          ))}
        </div>
      ) : null}
      <Handle type="source" position={Position.Right} />
    </section>
  );
});
