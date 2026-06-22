import React, { memo, useMemo, useState } from "react";
import { Handle, NodeProps, Position } from "@xyflow/react";
import { ErdTableNodeData } from "./erdFlowModel";

const MAX_COLUMNS_PER_NODE = 26;

export const ErdTableNode = memo(function ErdTableNode({ data }: NodeProps) {
  const nodeData = data as ErdTableNodeData;
  const node = nodeData.presentation;
  const [expanded, setExpanded] = useState(false);
  const columnMetadataById = useMemo(() => new Map(node.columnMetadata.map((metadata) => [metadata.columnId, metadata])), [node.columnMetadata]);
  const tableSecurityIndicators = useMemo(() => securityIndicatorsForTags(node.metadata?.tags ?? []), [node.metadata?.tags]);
  const tableComment = (node.table.comment ?? node.metadata?.comment ?? "").trim();
  const visibleTags = (node.metadata?.tags ?? []).filter((tag) => !securityIndicatorForTag(tag));
  const visibleColumns = expanded ? node.columns : node.columns.slice(0, MAX_COLUMNS_PER_NODE);
  const overflowCount = Math.max(0, node.columns.length - MAX_COLUMNS_PER_NODE);

  return (
    <section className={`erd-table-node${nodeData.center ? " center" : ""}${nodeData.muted ? " muted" : ""}`}>
      <Handle type="target" position={Position.Left} />
      <header className="erd-table-header">
        <span className="erd-table-icon" aria-hidden="true">▦</span>
        <span className="erd-table-title">
          <span className="erd-table-name">{node.table.name}</span>
          {tableComment ? <span className="erd-table-title-comment" title={tableComment}>{tableComment}</span> : null}
        </span>
        {tableSecurityIndicators.includes("personalInfo") ? <SecurityIcon kind="personalInfo" /> : null}
        {tableSecurityIndicators.includes("encrypted") ? <SecurityIcon kind="encrypted" /> : null}
        {nodeData.muted ? <span className="erd-table-muted" title="Inactive table">⊗</span> : null}
      </header>
      {visibleTags.length ? (
        <div className="erd-table-tags">{visibleTags.map((tag) => <span key={tag}>{tag}</span>)}</div>
      ) : null}
      <div className="erd-column-list">
        {visibleColumns.map((column) => {
          const metadata = columnMetadataById.get(column.id);
          return (
            <div className="erd-column-row" key={column.id}>
              <div className="erd-column-main">
                <span className="erd-column-name">{column.name}</span>
                <span className="erd-column-type">{column.dataType}</span>
                <span className="erd-column-security-icons">
                  {metadata?.personalInfo ? <SecurityIcon kind="personalInfo" /> : null}
                  {metadata?.encrypted ? <SecurityIcon kind="encrypted" /> : null}
                </span>
              </div>
              {column.comment ? <span className="erd-column-comment">{column.comment}</span> : null}
            </div>
          );
        })}
        {overflowCount > 0 ? (
          <button className="erd-column-collapse-toggle nodrag" type="button" onClick={() => setExpanded((value) => !value)}>
            {expanded ? "Collapse" : `Show ${overflowCount} more`}
          </button>
        ) : null}
      </div>
      {node.keyColumns.length ? (
        <div className="erd-key-columns">
          <h3>KEY COLUMNS</h3>
          {node.keyColumns.map((keyColumn) => (
            <div className="erd-column-row" key={keyColumn.column.id}>
              <div className="erd-column-main">
                <span className="erd-key-role">{keyColumn.role}</span>
                <span className="erd-column-name">{keyColumn.column.name}</span>
                <span className="erd-column-type">{keyColumn.column.dataType}</span>
              </div>
              {keyColumn.column.comment ? <span className="erd-column-comment">{keyColumn.column.comment}</span> : null}
            </div>
          ))}
        </div>
      ) : null}
      <Handle type="source" position={Position.Right} />
    </section>
  );
});

type SecurityIndicator = "personalInfo" | "encrypted";

function SecurityIcon({ kind }: { kind: SecurityIndicator }) {
  return (
    <span
      className={`erd-security-icon ${kind === "personalInfo" ? "erd-pii-icon" : "erd-encrypted-icon"}`}
      title={kind === "personalInfo" ? "Personal info" : "Encrypted"}
      aria-label={kind === "personalInfo" ? "Personal info" : "Encrypted"}
    />
  );
}

function securityIndicatorsForTags(tags: string[]): SecurityIndicator[] {
  return [...new Set(tags.map(securityIndicatorForTag).filter((value): value is SecurityIndicator => Boolean(value)))];
}

function securityIndicatorForTag(tag: string): SecurityIndicator | undefined {
  const tokens = tag.split(":").map((value) => value.trim().toLowerCase());
  if (tokens.some((token) => token === "개인정보" || token === "개인 정보" || token === "pii" || token === "personal info" || token === "personal information")) {
    return "personalInfo";
  }
  if (tokens.some((token) => token === "암호화" || token === "encrypted" || token === "encryption")) {
    return "encrypted";
  }
  return undefined;
}
