import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { GraphNodeDto } from "@gptdba/core";
import { messages } from "../../i18n/messages";
import { COLLAPSE_AT, visibleColumnCount } from "../../lib/erdLayout";

export interface ErdNodeData extends Record<string, unknown> {
  node: GraphNodeDto;
  expanded: boolean;
  onToggle: (id: string) => void;
}

export type ErdFlowNode = Node<ErdNodeData, "erd">;

export function ErdNode({ data }: NodeProps<ErdFlowNode>) {
  const { node, expanded, onToggle } = data;
  const total = node.columns.length;
  const shown = node.columns.slice(0, visibleColumnCount(total, expanded));
  const collapsible = total > COLLAPSE_AT;
  return (
    <div className="erd-card">
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="erd-card-head">
        <strong className="erd-node-name">{node.name}</strong>
        <span className="erd-node-schema">{node.schemaName}</span>
        {collapsible ? (
          <button
            type="button"
            className="erd-toggle nodrag"
            aria-label={expanded ? messages.erdCollapseColumns(node.name) : messages.erdExpandColumns(node.name)}
            aria-expanded={expanded}
            onClick={(e) => {
              e.stopPropagation();
              onToggle(node.id);
            }}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {expanded ? "▴" : "▾"}
          </button>
        ) : null}
      </div>
      <ul className="erd-cols">
        {shown.map((c) => (
          <li key={c.id} className="erd-col">
            <span className="erd-col-marks">
              {c.isPrimaryKey ? <b className="erd-mark erd-mark-pk">PK</b> : null}
              {c.isForeignKey ? <b className="erd-mark erd-mark-fk">FK</b> : null}
            </span>
            <span className="erd-col-name">{c.name}</span>
            <span className="erd-col-type">{c.dataType}</span>
          </li>
        ))}
        {shown.length < total ? <li className="erd-more">{messages.erdMoreColumns(total - shown.length)}</li> : null}
      </ul>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}
