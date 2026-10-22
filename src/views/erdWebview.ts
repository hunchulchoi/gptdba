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
  ErdPresentationLayout,
  ErdPresentationModel,
  ErdPresentationNode,
  ErdKeyColumnsForTable,
  ErdPresentationKeyColumn,
} from "../core/erdPresentationModel";
import { CategoryTagChip, createCategoryTagChips } from "../core/semanticTagPresentation";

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
  displayTitle?: string;
  toolbarMode?: "default" | "tag";
  columnsByTableId?: Record<string, ColumnMetadata[]>;
  keyColumnsByTableId?: Record<string, ErdKeyColumnsForTable>;
  overlay?: SemanticOverlay;
  layout?: ErdPresentationLayout;
}

export interface ErdWebviewAssets {
  scriptUri: string;
  styleUri: string;
}

const NODE_HEADER_HEIGHT = 54;
const NODE_COLUMN_START_Y = 76;
const NODE_COLUMN_ROW_HEIGHT = 22;
const NODE_COLUMN_COMMENT_EXTRA_HEIGHT = 14;
const MAX_COLUMNS_PER_NODE = 26;
const TAG_LINE_HEIGHT = 14;
const TAG_MAX_LINE_CHARS = 32;

export function renderErdWebviewHtml(graph: ErdGraph, options: ErdWebviewOptions = { depth: 1 }, assets?: ErdWebviewAssets): string {
  const model = createErdPresentationModel(graph, options);
  const displayTitle = options.displayTitle ?? `ERD Around ${model.centerTableName}`;
  const scriptUri = assets?.scriptUri ?? "erd.js";
  const styleUri = assets?.styleUri ?? "erd.css";
  const viewState = {
    title: displayTitle,
    depth: model.depth,
    tableCountText: model.tableCountText,
    relationshipCountText: model.relationshipCountText,
    toolbarMode: options.toolbarMode ?? "default",
  };

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>GPTDBA ERD</title>
  <link rel="stylesheet" href="${escapeHtml(styleUri)}">
</head>
<body>
  <div id="root"></div>
  <script>
    window.__GPTDBA_ERD_MODEL__ = ${escapeScriptJson(model)};
    window.__GPTDBA_ERD_VIEW__ = ${escapeScriptJson(viewState)};
  </script>
  <script type="module" src="${escapeHtml(scriptUri)}"></script>
</body>
</html>`;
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

    .zoom-controls {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      margin-right: 6px;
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

    .zoom-button {
      min-width: 34px;
    }

    .zoom-value {
      min-width: 44px;
      color: var(--muted);
      font-size: 12px;
      text-align: center;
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

    .erd-node-table {
      fill: color-mix(in srgb, var(--node), var(--vscode-charts-blue) 18%);
      stroke: var(--border);
      stroke-width: 1;
      rx: 0;
    }

    .erd-node-header {
      fill: color-mix(in srgb, var(--node-active), var(--node) 35%);
      stroke: var(--border);
      stroke-width: 1;
      rx: 0;
    }

    .erd-node-header[data-node-drag-handle] {
      cursor: grab;
    }

    .node.is-dragging .erd-node-header {
      cursor: grabbing;
    }

    .node[data-table-id] {
      cursor: pointer;
    }

    .node[data-table-id]:hover .erd-node-table,
    .node[data-table-id]:hover .erd-node-header {
      stroke: var(--accent);
      stroke-width: 2;
    }

    .node.center .erd-node-table {
      fill: color-mix(in srgb, var(--node-active), var(--node) 55%);
      stroke: var(--accent);
      stroke-width: 1.5;
    }

    .node.center .erd-node-header {
      fill: color-mix(in srgb, var(--node-active), var(--accent) 16%);
      stroke: var(--accent);
      stroke-width: 1.5;
    }

    .node-muted .erd-node-table {
      fill: color-mix(in srgb, var(--node), var(--surface) 62%);
      stroke: color-mix(in srgb, var(--border), var(--surface) 45%);
    }

    .node-muted .erd-node-header {
      fill: color-mix(in srgb, var(--node), var(--surface) 72%);
      stroke: color-mix(in srgb, var(--border), var(--surface) 45%);
    }

    .node-muted text,
    .node-muted .erd-table-icon {
      opacity: 0.58;
    }

    .node text {
      fill: var(--text);
    }

    .node.center text {
      fill: var(--node-active-text);
    }

    .node-title {
      font-size: 16px;
      font-weight: 650;
    }

    .node-table-comment {
      font-size: 11px;
      fill: var(--muted);
    }

    .columns {
      font-size: 14px;
      font-weight: 600;
    }

    .erd-column-icon {
      fill: none;
      stroke: var(--muted);
      stroke-width: 1.2;
    }

    .erd-key-icon {
      fill: none;
      stroke: var(--vscode-charts-yellow);
      stroke-linecap: round;
      stroke-linejoin: round;
      stroke-width: 1.35;
    }

    .erd-security-icon {
      fill: none;
      stroke-linecap: round;
      stroke-linejoin: round;
      stroke-width: 1.5;
    }

    .erd-pii-icon {
      stroke: var(--vscode-charts-red);
    }

    .erd-encrypted-icon {
      stroke: var(--vscode-charts-green);
    }

    .column-type {
      fill: var(--muted);
      font-weight: 500;
    }

    .column-badge {
      fill: var(--vscode-charts-yellow);
      font-size: 10px;
    }

    .erd-column-collapse-toggle {
      cursor: pointer;
    }

    .erd-column-collapse-toggle rect {
      fill: color-mix(in srgb, var(--node), var(--accent) 12%);
      stroke: var(--border);
      stroke-width: 1;
    }

    .erd-column-collapse-toggle text {
      fill: var(--muted);
      font-size: 11px;
      font-weight: 650;
    }

    .is-hidden {
      display: none;
    }

    .key-section-title {
      fill: var(--muted);
      font-size: 11px;
      font-weight: 650;
      text-transform: uppercase;
    }

    .erd-column-comment {
      fill: var(--vscode-descriptionForeground);
      font-size: 11px;
      font-weight: 500;
      opacity: 0.72;
    }

    .erd-table-icon {
      fill: none;
      stroke: var(--text);
      stroke-width: 1.1;
      opacity: 0.9;
    }

    .erd-table-icon-inactive .erd-inactive-table-marker circle {
      fill: var(--vscode-charts-red);
      stroke: var(--node);
      stroke-width: 1.2;
    }

    .erd-table-icon-inactive .erd-inactive-table-marker line {
      stroke: var(--vscode-editor-background);
      stroke-width: 1.35;
      stroke-linecap: round;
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

    .node.center .erd-column-comment {
      fill: var(--vscode-descriptionForeground);
      opacity: 0.72;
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
      <h1>${escapeHtml(displayTitle)}</h1>
      <div>
        <div class="meta">
          <span>${escapeHtml(model.tableCountText)}</span>
          <span>${escapeHtml(model.relationshipCountText)}</span>
          <span>${escapeHtml(model.centerTableId)}</span>
        </div>
        <div class="controls" aria-label="ERD depth">
          <span class="zoom-controls" aria-label="ERD zoom">
            <button class="depth-button zoom-button" type="button" data-zoom-action="out" title="Zoom out">-</button>
            <button class="depth-button zoom-button" type="button" data-zoom-action="reset" title="Reset zoom"><span data-zoom-value>100%</span></button>
            <button class="depth-button zoom-button" type="button" data-zoom-action="in" title="Zoom in">+</button>
          </span>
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
        if (node.dataset.suppressNavigate === "true") {
          delete node.dataset.suppressNavigate;
          return;
        }
        vscode.postMessage({
          type: "navigateToTable",
          tableId: node.getAttribute("data-table-id"),
          depth: ${options.depth}
        });
      });
    });
    function setNodePosition(node, x, y) {
      const nextX = Math.round(x * 10) / 10;
      const nextY = Math.round(y * 10) / 10;
      node.dataset.nodeX = String(nextX);
      node.dataset.nodeY = String(nextY);
      node.setAttribute("transform", "translate(" + nextX + ", " + nextY + ")");
    }
    function nodeBounds(node) {
      const tableRect = node.querySelector(".erd-node-table");
      return {
        x: Number(node.dataset.nodeX || "0"),
        y: Number(node.dataset.nodeY || "0"),
        width: Number(node.dataset.nodeWidth || tableRect?.getAttribute("width") || "0"),
        height: Number(tableRect?.getAttribute("height") || node.dataset.nodeHeight || "0")
      };
    }
    function nodeAnchor(sourceBounds, targetBounds) {
      const sourceCenterX = sourceBounds.x + sourceBounds.width / 2;
      const sourceCenterY = sourceBounds.y + sourceBounds.height / 2;
      const targetCenterX = targetBounds.x + targetBounds.width / 2;
      const targetCenterY = targetBounds.y + targetBounds.height / 2;
      const dx = targetCenterX - sourceCenterX;
      const dy = targetCenterY - sourceCenterY;
      if (dx === 0 && dy === 0) {
        return { x: sourceCenterX, y: sourceCenterY };
      }
      const scaleX = dx === 0 ? Number.POSITIVE_INFINITY : Math.abs((sourceBounds.width / 2) / dx);
      const scaleY = dy === 0 ? Number.POSITIVE_INFINITY : Math.abs((sourceBounds.height / 2) / dy);
      const scale = Math.min(scaleX, scaleY);
      return {
        x: sourceCenterX + dx * scale,
        y: sourceCenterY + dy * scale
      };
    }
    function updateConnectedEdges() {
      document.querySelectorAll("[data-edge-source-table-id]").forEach((edge) => {
        const source = document.querySelector('[data-table-id="' + edge.getAttribute("data-edge-source-table-id") + '"]');
        const target = document.querySelector('[data-table-id="' + edge.getAttribute("data-edge-target-table-id") + '"]');
        const line = edge.querySelector("line");
        const label = edge.querySelector("[data-edge-label]");
        if (!source || !target || !line || !label) {
          return;
        }
        const sourceBounds = nodeBounds(source);
        const targetBounds = nodeBounds(target);
        const start = nodeAnchor(sourceBounds, targetBounds);
        const end = nodeAnchor(targetBounds, sourceBounds);
        const midX = (start.x + end.x) / 2;
        const midY = (start.y + end.y) / 2;
        line.setAttribute("x1", String(start.x));
        line.setAttribute("y1", String(start.y));
        line.setAttribute("x2", String(end.x));
        line.setAttribute("y2", String(end.y));
        label.setAttribute("x", String(midX));
        label.setAttribute("y", String(midY + Number(edge.getAttribute("data-edge-label-offset") || "0")));
      });
    }
    let activeNodeDrag;
    function startNodeDrag(event) {
      if (event.button !== 0) {
        return;
      }
      const node = event.target.closest(".node");
      if (!node) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      activeNodeDrag = {
        node,
        handle: event.target,
        pointerId: event.pointerId,
        startClientX: event.clientX,
        startClientY: event.clientY,
        startX: Number(node.dataset.nodeX || "0"),
        startY: Number(node.dataset.nodeY || "0"),
        moved: false
      };
      node.classList.add("is-dragging");
      event.target.setPointerCapture?.(event.pointerId);
    }
    function dragNode(event) {
      if (!activeNodeDrag) {
        return;
      }
      const clientDeltaX = event.clientX - activeNodeDrag.startClientX;
      const clientDeltaY = event.clientY - activeNodeDrag.startClientY;
      if (Math.abs(clientDeltaX) > 3 || Math.abs(clientDeltaY) > 3) {
        activeNodeDrag.moved = true;
      }
      setNodePosition(
        activeNodeDrag.node,
        activeNodeDrag.startX + clientDeltaX / zoom,
        activeNodeDrag.startY + clientDeltaY / zoom
      );
      updateConnectedEdges();
    }
    function endNodeDrag(event) {
      if (!activeNodeDrag) {
        return;
      }
      if (activeNodeDrag.moved) {
        activeNodeDrag.node.dataset.suppressNavigate = "true";
      }
      activeNodeDrag.node.classList.remove("is-dragging");
      try {
        activeNodeDrag.handle.releasePointerCapture?.(activeNodeDrag.pointerId);
      } catch {
        // Pointer capture may already be released when VS Code webview focus changes.
      }
      activeNodeDrag = undefined;
    }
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
    document.querySelectorAll("[data-node-drag-handle]").forEach((handle) => {
      handle.addEventListener("pointerdown", startNodeDrag);
    });
    document.addEventListener("pointermove", dragNode);
    document.addEventListener("pointerup", endNodeDrag);
    document.addEventListener("pointercancel", endNodeDrag);
    function toggleOverflowColumns(toggle) {
      const node = toggle.closest(".node");
      if (!node) {
        return;
      }
      const expanded = toggle.getAttribute("aria-expanded") === "true";
      const nextExpanded = !expanded;
      const overflowHeight = Number(toggle.getAttribute("data-overflow-height") || "0");
      node.querySelectorAll("[data-overflow-row]").forEach((row) => {
        row.classList.toggle("is-hidden", !nextExpanded);
      });
      toggle.querySelector("[data-toggle-collapsed-label]")?.classList.toggle("is-hidden", nextExpanded);
      toggle.querySelector("[data-toggle-expanded-label]")?.classList.toggle("is-hidden", !nextExpanded);
      toggle.setAttribute("aria-expanded", String(nextExpanded));
      const tableRect = node.querySelector(".erd-node-table");
      if (tableRect) {
        const baseHeight = Number(tableRect.getAttribute("data-base-height") || tableRect.getAttribute("height") || "0");
        tableRect.setAttribute("height", String(baseHeight + (nextExpanded ? overflowHeight : 0)));
      }
      const keySection = node.querySelector("[data-key-section]");
      if (keySection) {
        keySection.setAttribute("transform", nextExpanded ? "translate(0 " + overflowHeight + ")" : "");
      }
    }
    document.querySelectorAll("[data-column-toggle]").forEach((toggle) => {
      toggle.addEventListener("click", (event) => {
        event.stopPropagation();
        toggleOverflowColumns(toggle);
      });
      toggle.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        toggleOverflowColumns(toggle);
      });
    });
    const graphSvg = document.querySelector("[data-erd-svg]");
    const zoomLayer = document.querySelector(".erd-zoom-layer");
    const zoomValue = document.querySelector("[data-zoom-value]");
    let zoom = 1;
    function applyZoom(nextZoom) {
      if (!graphSvg || !zoomLayer || !zoomValue) {
        return;
      }
      zoom = Math.max(0.4, Math.min(2.5, Math.round(nextZoom * 10) / 10));
      const baseWidth = Number(graphSvg.getAttribute("data-base-width"));
      const baseHeight = Number(graphSvg.getAttribute("data-base-height"));
      zoomLayer.setAttribute("transform", "scale(" + zoom + ")");
      graphSvg.style.minWidth = Math.round(baseWidth * zoom) + "px";
      graphSvg.style.minHeight = Math.round(baseHeight * zoom) + "px";
      graphSvg.setAttribute("width", String(Math.round(baseWidth * zoom)));
      graphSvg.setAttribute("height", String(Math.round(baseHeight * zoom)));
      graphSvg.setAttribute("viewBox", "0 0 " + Math.round(baseWidth * zoom) + " " + Math.round(baseHeight * zoom));
      zoomValue.textContent = Math.round(zoom * 100) + "%";
    }
    document.querySelectorAll("[data-zoom-action]").forEach((button) => {
      button.addEventListener("click", () => {
        const action = button.getAttribute("data-zoom-action");
        if (action === "in") {
          applyZoom(zoom + 0.1);
        } else if (action === "out") {
          applyZoom(zoom - 0.1);
        } else {
          applyZoom(1);
        }
      });
    });
    applyZoom(1);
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
    <svg data-erd-svg data-base-width="${model.width}" data-base-height="${model.height}" width="${model.width}" height="${model.height}" viewBox="0 0 ${model.width} ${model.height}" role="img" aria-label="ERD around ${escapeHtml(model.centerTableName)}">
      <g class="erd-zoom-layer">
        ${edges}
        ${semanticEdges}
        ${nodes}
      </g>
    </svg>
  </section>`;
}

function renderEdge(edge: { sourceTableId: string; targetTableId: string; x1: number; y1: number; x2: number; y2: number; label: string }): string {
  const midX = (edge.x1 + edge.x2) / 2;
  const midY = (edge.y1 + edge.y2) / 2;
  return `<g data-edge-source-table-id="${escapeHtml(edge.sourceTableId)}" data-edge-target-table-id="${escapeHtml(edge.targetTableId)}" data-edge-label-offset="-8">
    <line class="edge" x1="${edge.x1}" y1="${edge.y1}" x2="${edge.x2}" y2="${edge.y2}" />
    <text class="edge-label" data-edge-label x="${midX}" y="${midY - 8}" text-anchor="middle">${escapeHtml(edge.label)}</text>
  </g>`;
}

function renderSemanticRelation(
  relation: { sourceTableId: string; targetTableId: string; x1: number; y1: number; x2: number; y2: number; label: string; note?: string },
): string {
  const midX = (relation.x1 + relation.x2) / 2;
  const midY = (relation.y1 + relation.y2) / 2;
  const title = relation.note ? `<title>${escapeHtml(relation.note)}</title>` : "";
  return `<g data-edge-source-table-id="${escapeHtml(relation.sourceTableId)}" data-edge-target-table-id="${escapeHtml(relation.targetTableId)}" data-edge-label-offset="16">
    ${title}
    <line class="semantic-edge" x1="${relation.x1}" y1="${relation.y1}" x2="${relation.x2}" y2="${relation.y2}" />
    <text class="semantic-label" data-edge-label x="${midX}" y="${midY + 16}" text-anchor="middle">${escapeHtml(relation.label)}</text>
  </g>`;
}

function renderNode(positioned: ErdPresentationNode): string {
  const { table, x, y, center, columns, keyColumns } = positioned;
  const muted = positioned.metadata?.usageStatus === "inactive";
  const className = ["node", center ? "center" : undefined, muted ? "node-muted" : undefined].filter(Boolean).join(" ");
  const tableComment = positioned.metadata?.comment ?? table.comment;
  const tableSecurity = tableSecurityIndicators(positioned.metadata);
  const tagLines = tableTagLines(positioned.metadata);
  const headerLineCount = Math.max(tagLines.length, tableSecurity.length > 0 ? 1 : 0);
  const headerHeight = nodeHeaderHeight(headerLineCount);
  const columnStartY = columnStartYForTagLines(headerLineCount);
  const title = [
    formatKindAndUsage(table.kind, positioned.metadata?.usageStatus),
    positioned.note?.note,
    positioned.note?.note ? truncate(positioned.note.note, 30) : undefined,
    positioned.metadata?.note,
  ].filter(Boolean).join("\n");
  return `<g class="${className}" data-table-id="${escapeHtml(table.id)}" data-node-x="${x}" data-node-y="${y}" data-node-width="${positioned.width}" data-node-height="${positioned.height}" transform="translate(${x}, ${y})">
    ${title ? `<title>${escapeHtml(title)}</title>` : ""}
    <rect class="erd-node-table" data-base-height="${positioned.height}" width="${positioned.width}" height="${positioned.height}" />
    <rect class="erd-node-header" data-node-drag-handle width="${positioned.width}" height="${headerHeight}" />
    ${renderTableIcon(30, 10, positioned.metadata?.usageStatus === "inactive")}
    <text class="node-title" x="56" y="22">${escapeHtml(table.name)}</text>
    ${tableComment ? `<text class="node-table-comment" x="${Math.min(positioned.width - 20, 56 + table.name.length * 9 + 10)}" y="22">${escapeHtml(formatInlineComment(tableComment, 28))}</text>` : ""}
    ${renderTags(tagLines, tableSecurity)}
    ${renderColumns(columns, positioned.columnMetadata, positioned.width, columnStartY, keyColumns.length === 0)}
    ${renderKeyColumns(keyColumns, positioned.columnMetadata, positioned.width, keySectionY(columnStartY, columns, positioned.columnMetadata))}
  </g>`;
}

function renderColumns(
  columns: ColumnMetadata[],
  columnMetadata: ColumnMetadataOverlay[],
  nodeWidth: number,
  columnStartY = NODE_COLUMN_START_Y,
  showEmpty = true,
): string {
  if (columns.length === 0) {
    if (!showEmpty) {
      return "";
    }
    return `<text class="columns column-type" x="22" y="${columnStartY}">No indexed columns</text>`;
  }

  const metadataByColumnId = new Map(columnMetadata.map((metadata) => [metadata.columnId, metadata]));
  const visibleColumns = columns.slice(0, MAX_COLUMNS_PER_NODE);
  const overflowColumns = columns.slice(MAX_COLUMNS_PER_NODE);
  let nextY = columnStartY;
  const rows = visibleColumns.map((column) => {
    const y = nextY;
    const metadata = metadataByColumnId.get(column.id);
    const comment = metadata?.comment ?? column.comment;
    nextY += columnRowHeight(comment);
    return renderColumnRow(column, metadata, nodeWidth, y);
  }).join("\n");

  if (overflowColumns.length === 0) {
    return rows;
  }

  const toggleY = nextY;
  nextY += NODE_COLUMN_ROW_HEIGHT;
  let overflowHeight = 0;
  const overflowRows = overflowColumns.map((column) => {
    const y = nextY + overflowHeight;
    const metadata = metadataByColumnId.get(column.id);
    const comment = metadata?.comment ?? column.comment;
    overflowHeight += columnRowHeight(comment);
    return renderColumnRow(column, metadata, nodeWidth, y, "erd-column-row erd-overflow-column-row is-hidden", "data-overflow-row");
  }).join("\n");

  return `${rows}
    ${renderColumnCollapseToggle(overflowColumns.length, toggleY, overflowHeight)}
    ${overflowRows}`;
}

function renderColumnRow(
  column: ColumnMetadata,
  metadata: ColumnMetadataOverlay | undefined,
  nodeWidth: number,
  y: number,
  className = "erd-column-row",
  attributes = "",
): string {
  const comment = metadata?.comment ?? column.comment;
  const textX = columnTextX(metadata, 44);
  return `<g class="${className}"${attributes ? ` ${attributes}` : ""}>
        ${renderColumnIcon(24, y - 12)}
        ${renderSecurityIcons(metadata, 44, y - 13)}
        <text class="columns" x="${textX}" y="${y}">
          <tspan>${escapeHtml(column.name)}</tspan>
        </text>
        ${comment ? `<text class="erd-column-comment" x="${textX}" y="${y + 13}">${escapeHtml(truncate(comment, 34))}</text>` : ""}
        <text class="columns column-type erd-column-type" x="${nodeWidth - 14}" y="${y}" text-anchor="end">${escapeHtml(column.dataType)}</text>
      </g>`;
}

function renderColumnCollapseToggle(count: number, y: number, overflowHeight: number): string {
  return `<g class="erd-column-collapse-toggle" role="button" tabindex="0" data-column-toggle data-overflow-height="${overflowHeight}" aria-expanded="false" aria-label="Show ${count} more columns" transform="translate(44, ${y - 13})">
        <rect width="104" height="18" rx="3" />
        <text x="8" y="13">
          <tspan data-toggle-collapsed-label>Show ${count} more</tspan>
          <tspan class="is-hidden" data-toggle-expanded-label>Collapse</tspan>
        </text>
      </g>`;
}

function renderKeyColumns(
  keyColumns: ErdPresentationKeyColumn[],
  columnMetadata: ColumnMetadataOverlay[],
  nodeWidth: number,
  y: number,
): string {
  if (keyColumns.length === 0) {
    return "";
  }

  const metadataByColumnId = new Map(columnMetadata.map((metadata) => [metadata.columnId, metadata]));
  let nextY = y + NODE_COLUMN_ROW_HEIGHT;
  const rows = keyColumns.slice(0, MAX_COLUMNS_PER_NODE).map((keyColumn) => {
    const rowY = nextY;
    const metadata = metadataByColumnId.get(keyColumn.column.id);
    const comment = metadata?.comment ?? keyColumn.column.comment;
    const textX = columnTextX(metadata, 44);
    nextY += columnRowHeight(comment);
    return `<g class="erd-column-row erd-key-column-row">
        ${renderKeyColumnIcon(22, rowY - 14)}
        ${renderSecurityIcons(metadata, 50, rowY - 13)}
        <text class="columns" x="${textX + 6}" y="${rowY}">
          <tspan>${escapeHtml(keyColumn.column.name)}</tspan>
          <tspan class="column-badge"> ${escapeHtml(keyColumn.role)}</tspan>
        </text>
        ${comment ? `<text class="erd-column-comment" x="${textX + 6}" y="${rowY + 13}">${escapeHtml(truncate(comment, 34))}</text>` : ""}
        <text class="columns column-type erd-column-type" x="${nodeWidth - 14}" y="${rowY}" text-anchor="end">${escapeHtml(keyColumn.column.dataType)}</text>
      </g>`;
  }).join("\n");

  return `<g class="erd-key-columns" data-key-section>
    <text class="key-section-title" x="22" y="${y}">Key columns</text>
    ${rows}
  </g>`;
}

function keySectionY(
  columnStartY: number,
  columns: ColumnMetadata[],
  columnMetadata: ColumnMetadataOverlay[],
): number {
  const metadataByColumnId = new Map(columnMetadata.map((metadata) => [metadata.columnId, metadata]));
  const regularColumnsHeight = columns.slice(0, MAX_COLUMNS_PER_NODE).reduce((sum, column) => {
    const comment = metadataByColumnId.get(column.id)?.comment ?? column.comment;
    return sum + columnRowHeight(comment);
  }, 0);
  return columnStartY + regularColumnsHeight + NODE_COLUMN_ROW_HEIGHT;
}

function renderTableIcon(x: number, y: number, inactive = false): string {
  const inactiveMarker = inactive
    ? `<g class="erd-inactive-table-marker">
      <title>Inactive table</title>
      <circle cx="13" cy="13" r="4.6" />
      <line x1="11.2" y1="11.2" x2="14.8" y2="14.8" />
      <line x1="14.8" y1="11.2" x2="11.2" y2="14.8" />
    </g>`
    : "";
  return `<g class="erd-table-icon${inactive ? " erd-table-icon-inactive" : ""}" transform="translate(${x}, ${y})">
    <rect width="14" height="14" rx="1" />
    <line x1="0" y1="5" x2="14" y2="5" />
    <line x1="5" y1="0" x2="5" y2="14" />
    <line x1="10" y1="0" x2="10" y2="14" />
    ${inactiveMarker}
  </g>`;
}

function renderColumnIcon(x: number, y: number): string {
  return `<g class="erd-column-icon" transform="translate(${x}, ${y})">
    <rect width="14" height="14" rx="2" />
  </g>`;
}

function renderKeyColumnIcon(x: number, y: number): string {
  return `<g class="erd-key-icon" transform="translate(${x}, ${y})">
    <circle cx="5.5" cy="7" r="3" />
    <line x1="8.5" y1="7" x2="16" y2="7" />
    <line x1="12.5" y1="7" x2="12.5" y2="10" />
    <line x1="15.5" y1="7" x2="15.5" y2="10" />
  </g>`;
}

function renderSecurityIcons(metadata: ColumnMetadataOverlay | undefined, x: number, y: number): string {
  if (!metadata?.personalInfo && !metadata?.encrypted) {
    return "";
  }

  const icons = [
    metadata.personalInfo ? renderPiiIcon(x, y) : "",
    metadata.encrypted ? renderEncryptedIcon(x + (metadata.personalInfo ? 18 : 0), y) : "",
  ].filter(Boolean);
  return icons.join("\n");
}

function renderPiiIcon(x: number, y: number): string {
  return `<g class="erd-security-icon erd-pii-icon" transform="translate(${x}, ${y})">
    <title>Personal information</title>
    <circle cx="7" cy="5" r="3" />
    <path d="M2.5 14c0-3 2-5 4.5-5s4.5 2 4.5 5" />
  </g>`;
}

function renderEncryptedIcon(x: number, y: number): string {
  return `<g class="erd-security-icon erd-encrypted-icon" transform="translate(${x}, ${y})">
    <title>Encrypted</title>
    <rect x="2" y="7" width="11" height="8" rx="1.5" />
    <path d="M4 7V5c0-2.2 1.4-3.5 3.5-3.5S11 2.8 11 5v2" />
  </g>`;
}

function columnTextX(metadata: ColumnMetadataOverlay | undefined, baseX: number): number {
  const iconCount = [metadata?.personalInfo, metadata?.encrypted].filter(Boolean).length;
  return iconCount === 0 ? baseX : baseX + iconCount * 18 + 2;
}

function columnRowHeight(comment?: string): number {
  return NODE_COLUMN_ROW_HEIGHT + (comment ? NODE_COLUMN_COMMENT_EXTRA_HEIGHT : 0);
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

function renderTags(tagLines: CategoryTagChip[][], security: SecurityIndicator[] = []): string {
  if (tagLines.length === 0 && security.length === 0) {
    return "";
  }

  const iconMarkup = security.map((indicator, index) => {
    const x = 56 + index * 18;
    return indicator === "personalInfo" ? renderPiiIcon(x, 29) : renderEncryptedIcon(x, 29);
  }).join("\n");
  if (tagLines.length === 0) {
    return `<g class="erd-table-tags">${iconMarkup}</g>`;
  }

  const textX = 56 + security.length * 18 + (security.length > 0 ? 4 : 0);
  const spans = tagLines.flatMap((line, lineIndex) => {
    return line.map((chip, chipIndex) => {
      const position = lineIndex === 0 && chipIndex === 0
        ? ""
        : chipIndex === 0
          ? ` x="56" dy="${TAG_LINE_HEIGHT}"`
          : ' dx="6"';
      return `<tspan${position} fill="${escapeHtml(chip.textColor)}" font-weight="650">${escapeHtml(truncate(chip.label, 14))}</tspan>`;
    });
  }).join("");
  return `<g class="erd-table-tags">${iconMarkup}<text class="tags" x="${textX}" y="42">${spans}</text></g>`;
}

function tableTagLines(metadata?: TableMetadataOverlay): CategoryTagChip[][] {
  if (!metadata?.tags?.length) {
    return [];
  }

  return wrapTagChips(createCategoryTagChips("", metadata.tags).filter((chip) => !securityIndicatorForTag(chip)));
}

type SecurityIndicator = "personalInfo" | "encrypted";

function tableSecurityIndicators(metadata?: TableMetadataOverlay): SecurityIndicator[] {
  const chips = createCategoryTagChips("", metadata?.tags ?? []);
  const indicators = chips.flatMap((chip) => securityIndicatorForTag(chip) ?? []);
  return [...new Set(indicators)];
}

function securityIndicatorForTag(chip: CategoryTagChip): SecurityIndicator | undefined {
  const tokens = [chip.category, chip.tag, chip.label].map((value) => value.trim().toLowerCase()).filter(Boolean);
  if (tokens.some((token) => token === "개인정보" || token === "개인 정보" || token === "pii" || token === "personal info" || token === "personal information")) {
    return "personalInfo";
  }
  if (tokens.some((token) => token === "암호화" || token === "encrypted" || token === "encryption")) {
    return "encrypted";
  }
  return undefined;
}

function wrapTagChips(chips: CategoryTagChip[]): CategoryTagChip[][] {
  const lines: CategoryTagChip[][] = [];
  let currentLine: CategoryTagChip[] = [];
  let currentLength = 0;

  for (const chip of chips) {
    const labelLength = truncate(chip.label, 14).length;
    const nextLength = currentLength + (currentLine.length > 0 ? 1 : 0) + labelLength;
    if (currentLine.length > 0 && nextLength > TAG_MAX_LINE_CHARS) {
      lines.push(currentLine);
      currentLine = [];
      currentLength = 0;
    }
    currentLine.push(chip);
    currentLength += (currentLine.length > 1 ? 1 : 0) + labelLength;
  }

  if (currentLine.length > 0) {
    lines.push(currentLine);
  }

  return lines;
}

function nodeHeaderHeight(tagLineCount: number): number {
  return NODE_HEADER_HEIGHT + Math.max(0, tagLineCount - 1) * TAG_LINE_HEIGHT;
}

function columnStartYForTagLines(tagLineCount: number): number {
  return NODE_COLUMN_START_Y + Math.max(0, tagLineCount - 1) * TAG_LINE_HEIGHT;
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

function formatInlineComment(value: string, length: number): string {
  return `/* ${truncate(value, length)} */`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
