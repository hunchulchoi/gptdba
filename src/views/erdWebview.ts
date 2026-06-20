import { ColumnMetadata, ErdGraph, TableMetadata } from "../domain/types";
import {
  ColumnMetadataOverlay,
  SemanticOverlay,
  SemanticRelation,
  TableMetadataOverlay,
  TableNote,
  TableUsageStatus,
} from "../domain/semanticOverlay";
import {
  createErdPresentationModel,
  ErdPresentationModel,
  ErdPresentationNode,
} from "../core/erdPresentationModel";
import { createCategoryTagChips } from "../core/semanticTagPresentation";

interface Point {
  x: number;
  y: number;
}

interface PositionedTable {
  table: TableMetadata;
  point: Point;
  center: boolean;
  columns: ColumnMetadata[];
  columnMetadata: ColumnMetadataOverlay[];
  note?: TableNote;
  metadata?: TableMetadataOverlay;
}

export interface ErdWebviewOptions {
  depth: 1 | 2;
  columnsByTableId?: Record<string, ColumnMetadata[]>;
  overlay?: SemanticOverlay;
}

const NODE_WIDTH = 190;
const NODE_HEIGHT = 142;
const MAX_COLUMNS_PER_NODE = 4;

export function renderErdWebviewHtml(graph: ErdGraph, options: ErdWebviewOptions = { depth: 1 }): string {
  const model = createErdPresentationModel(graph, options);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>GPTDBA ERD</title>
  <style>
    :root {
      color-scheme: light dark;
      --surface: var(--vscode-editor-background);
      --text: var(--vscode-editor-foreground);
      --muted: var(--vscode-descriptionForeground);
      --border: var(--vscode-panel-border);
      --accent: var(--vscode-focusBorder);
      --node: var(--vscode-sideBar-background);
      --node-active: var(--vscode-list-activeSelectionBackground);
      --node-active-text: var(--vscode-list-activeSelectionForeground);
      --semantic: var(--vscode-charts-purple);
    }

    body {
      margin: 0;
      background: var(--surface);
      color: var(--text);
      font-family: var(--vscode-font-family);
      font-size: var(--vscode-font-size);
    }

    .page {
      box-sizing: border-box;
      min-height: 100vh;
      padding: 18px;
      display: grid;
      grid-template-rows: auto 1fr;
      gap: 14px;
    }

    .toolbar {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 18px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 12px;
    }

    h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 600;
    }

    .meta {
      display: flex;
      flex-wrap: wrap;
      justify-content: flex-end;
      gap: 10px;
      color: var(--muted);
      font-size: 12px;
    }

    .controls {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 8px;
    }

    .depth-button {
      border: 1px solid var(--border);
      background: var(--node);
      color: var(--text);
      min-width: 58px;
      height: 28px;
      border-radius: 4px;
      font: inherit;
      font-size: 12px;
      cursor: pointer;
    }

    .depth-button.active {
      border-color: var(--accent);
      background: var(--node-active);
      color: var(--node-active-text);
    }

    .canvas {
      width: 100%;
      min-height: 0;
      overflow: auto;
      border: 1px solid var(--border);
      background: color-mix(in srgb, var(--surface), var(--node) 18%);
    }

    svg {
      display: block;
      min-width: ${model.width}px;
      min-height: ${model.height}px;
    }

    .edge {
      stroke: var(--muted);
      stroke-width: 1.5;
      fill: none;
    }

    .edge-label {
      fill: var(--muted);
      font-size: 11px;
    }

    .semantic-edge {
      stroke: var(--semantic);
      stroke-width: 1.7;
      stroke-dasharray: 6 5;
      fill: none;
    }

    .semantic-label {
      fill: var(--semantic);
      font-size: 11px;
      font-weight: 600;
    }

    .node rect {
      fill: var(--node);
      stroke: var(--border);
      stroke-width: 1;
      rx: 6;
    }

    .node[data-table-id] {
      cursor: pointer;
    }

    .node[data-table-id]:hover rect {
      stroke: var(--accent);
      stroke-width: 2;
    }

    .node.center rect {
      fill: var(--node-active);
      stroke: var(--accent);
      stroke-width: 1.5;
    }

    .node text {
      fill: var(--text);
    }

    .node.center text {
      fill: var(--node-active-text);
    }

    .node-kind {
      font-size: 11px;
      opacity: 0.75;
      text-transform: uppercase;
    }

    .columns {
      font-size: 11px;
    }

    .column-type {
      fill: var(--muted);
    }

    .column-badge {
      fill: var(--accent);
      font-size: 10px;
    }

    .node.center .column-type {
      fill: var(--node-active-text);
      opacity: 0.78;
    }

    .note {
      font-size: 10px;
      fill: var(--muted);
    }

    .metadata {
      font-size: 10px;
      fill: var(--muted);
    }

    .tags {
      font-size: 10px;
      fill: var(--accent);
    }

    .node.center .note {
      fill: var(--node-active-text);
      opacity: 0.82;
    }

    .node.center .metadata {
      fill: var(--node-active-text);
      opacity: 0.82;
    }

    .node.center .tags {
      fill: var(--node-active-text);
      opacity: 0.9;
    }

    .empty {
      padding: 28px;
      color: var(--muted);
    }
  </style>
</head>
<body>
  <main class="page">
    <header class="toolbar">
      <h1>ERD Around ${escapeHtml(model.centerTableName)}</h1>
      <div>
        <div class="meta">
          <span>${escapeHtml(model.tableCountText)}</span>
          <span>${escapeHtml(model.relationshipCountText)}</span>
          <span>${escapeHtml(model.centerTableId)}</span>
        </div>
        <div class="controls" aria-label="ERD depth">
          ${renderDepthButton(1, model.depth)}
          ${renderDepthButton(2, model.depth)}
          <button class="depth-button" type="button" data-action="editTableMetadata">Table Metadata</button>
          <button class="depth-button" type="button" data-action="addTableNote">Note</button>
          <button class="depth-button" type="button" data-action="addSemanticRelation">Semantic FK</button>
        </div>
      </div>
    </header>
    ${model.nodes.length === 0 ? renderEmptyState() : renderSvg(model)}
  </main>
  <script>
    const vscode = acquireVsCodeApi();
    document.querySelectorAll("[data-table-id]").forEach((node) => {
      node.addEventListener("click", () => {
        vscode.postMessage({
          type: "navigateToTable",
          tableId: node.getAttribute("data-table-id"),
          depth: ${options.depth}
        });
      });
    });
    document.querySelectorAll("[data-depth]").forEach((button) => {
      button.addEventListener("click", () => {
        vscode.postMessage({
          type: "changeDepth",
          tableId: ${JSON.stringify(model.centerTableId)},
          depth: Number(button.getAttribute("data-depth"))
        });
      });
    });
    document.querySelectorAll("[data-action]").forEach((button) => {
      button.addEventListener("click", () => {
        vscode.postMessage({
          type: button.getAttribute("data-action"),
          tableId: ${JSON.stringify(model.centerTableId)},
          depth: ${model.depth}
        });
      });
    });
  </script>
</body>
</html>`;
}

function renderDepthButton(depth: 1 | 2, selectedDepth: 1 | 2): string {
  const activeClass = depth === selectedDepth ? " active" : "";
  return `<button class="depth-button${activeClass}" type="button" data-depth="${depth}">${depth}-hop</button>`;
}

function renderSvg(model: ErdPresentationModel): string {
  const edges = model.edges.map(renderEdge).join("\n");
  const semanticEdges = model.semanticRelations.map(renderSemanticRelation).join("\n");
  const nodes = model.nodes.map(renderNode).join("\n");
  return `<section class="canvas" aria-label="ERD graph">
    <svg viewBox="0 0 ${model.width} ${model.height}" role="img" aria-label="ERD around ${escapeHtml(model.centerTableName)}">
      ${edges}
      ${semanticEdges}
      ${nodes}
    </svg>
  </section>`;
}

function renderEdge(edge: { x1: number; y1: number; x2: number; y2: number; label: string }): string {
  const midX = (edge.x1 + edge.x2) / 2;
  const midY = (edge.y1 + edge.y2) / 2;
  return `<g>
    <line class="edge" x1="${edge.x1}" y1="${edge.y1}" x2="${edge.x2}" y2="${edge.y2}" />
    <text class="edge-label" x="${midX}" y="${midY - 8}" text-anchor="middle">${escapeHtml(edge.label)}</text>
  </g>`;
}

function renderSemanticRelation(
  relation: { x1: number; y1: number; x2: number; y2: number; label: string; note?: string },
): string {
  const midX = (relation.x1 + relation.x2) / 2;
  const midY = (relation.y1 + relation.y2) / 2;
  const title = relation.note ? `<title>${escapeHtml(relation.note)}</title>` : "";
  return `<g>
    ${title}
    <line class="semantic-edge" x1="${relation.x1}" y1="${relation.y1}" x2="${relation.x2}" y2="${relation.y2}" />
    <text class="semantic-label" x="${midX}" y="${midY + 16}" text-anchor="middle">${escapeHtml(relation.label)}</text>
  </g>`;
}

function renderNode(positioned: ErdPresentationNode): string {
  const { table, x, y, center, columns } = positioned;
  const className = center ? "node center" : "node";
  return `<g class="${className}" data-table-id="${escapeHtml(table.id)}" transform="translate(${x}, ${y})">
    <rect width="${NODE_WIDTH}" height="${NODE_HEIGHT}" />
    <text x="14" y="28" font-weight="600">${escapeHtml(table.name)}</text>
    <text class="node-kind" x="14" y="52">${escapeHtml(formatKindAndUsage(table.kind, positioned.metadata?.usageStatus))}</text>
    ${renderColumns(columns, positioned.columnMetadata)}
    ${renderTags(positioned.metadata)}
    ${renderMetadata(positioned.metadata)}
    ${renderNote(positioned.note)}
  </g>`;
}

function renderColumns(columns: ColumnMetadata[], columnMetadata: ColumnMetadataOverlay[]): string {
  if (columns.length === 0) {
    return `<text class="columns column-type" x="14" y="78">No indexed columns</text>`;
  }

  const metadataByColumnId = new Map(columnMetadata.map((metadata) => [metadata.columnId, metadata]));
  const visibleColumns = columns.slice(0, MAX_COLUMNS_PER_NODE);
  const rows = visibleColumns
    .map((column, index) => {
      const y = 76 + index * 15;
      const badges = formatColumnBadges(metadataByColumnId.get(column.id));
      return `<text class="columns" x="14" y="${y}">
        <tspan>${escapeHtml(column.name)}</tspan>
        <tspan class="column-type"> ${escapeHtml(column.dataType)}${column.nullable ? "" : " not null"}</tspan>
        ${badges ? `<tspan class="column-badge"> ${escapeHtml(badges)}</tspan>` : ""}
      </text>`;
    })
    .join("\n");

  if (columns.length <= MAX_COLUMNS_PER_NODE) {
    return rows;
  }

  return `${rows}
    <text class="columns column-type" x="14" y="${76 + MAX_COLUMNS_PER_NODE * 15}">+${columns.length - MAX_COLUMNS_PER_NODE} more</text>`;
}

function formatColumnBadges(metadata?: ColumnMetadataOverlay): string {
  if (!metadata) {
    return "";
  }

  return [
    metadata.personalInfo ? "PII" : undefined,
    metadata.encrypted ? "encrypted" : undefined,
  ].filter(Boolean).join(" ");
}

function renderNote(note?: TableNote): string {
  if (!note?.note) {
    return "";
  }

  return `<text class="note" x="14" y="134">${escapeHtml(truncate(note.note, 30))}</text>`;
}

function renderMetadata(metadata?: TableMetadataOverlay): string {
  if (!metadata?.comment) {
    return "";
  }

  return `<text class="metadata" x="14" y="119">${escapeHtml(truncate(metadata.comment, 30))}</text>`;
}

function renderTags(metadata?: TableMetadataOverlay): string {
  if (!metadata?.tags?.length) {
    return "";
  }

  const chips = createCategoryTagChips(metadata.category ?? "", metadata.tags);
  const spans = chips.map((chip, index) => {
    const color = `hsl(${chip.hue} 68% ${chip.lightness}%)`;
    return `<tspan${index === 0 ? "" : ' dx="6"'} fill="${color}">${escapeHtml(truncate(chip.label, 14))}</tspan>`;
  }).join("");
  return `<text class="tags" x="14" y="106">${spans}</text>`;
}

function formatKindAndUsage(kind: TableMetadata["kind"], usageStatus?: TableUsageStatus): string {
  return [kind, usageStatus ? usageStatusLabel(usageStatus) : undefined].filter(Boolean).join(" · ");
}

function usageStatusLabel(status: TableUsageStatus): string {
  if (status === "inactive") {
    return "미사용";
  }
  if (status === "temporary") {
    return "임시";
  }
  return "사용";
}

function renderEmptyState(): string {
  return `<section class="empty">No tables found for this ERD neighborhood.</section>`;
}

function truncate(value: string, length: number): string {
  return value.length <= length ? value : `${value.slice(0, length - 1)}...`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
