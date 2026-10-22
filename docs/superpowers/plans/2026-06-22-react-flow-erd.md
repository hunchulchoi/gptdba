# React Flow ERD Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the hand-authored SVG ERD renderer with a React Flow renderer backed by the existing ELK layout.

**Architecture:** Keep `ErdGraph`, `ErdPresentationModel`, and `createElkErdLayout` as the IDE-neutral model and layout layers. Add an ERD webview React bundle that receives the presentation model JSON and renders custom React Flow table nodes and edges. Keep VS Code API usage inside `src/views/erdWebview.ts` and the webview bundle entry.

**Tech Stack:** TypeScript, VS Code webview, Vite, React, React DOM, `@xyflow/react`, existing `elkjs`.

---

### Task 1: Build Dependencies And Scripts

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Create: `vite.erd.config.ts`

- [ ] **Step 1: Install runtime and build dependencies**

Run: `npm install react react-dom @xyflow/react @vitejs/plugin-react --save-dev`

Expected: `package.json` and `package-lock.json` contain `react`, `react-dom`, `@xyflow/react`, and `@vitejs/plugin-react`.

- [ ] **Step 2: Add Vite ERD config**

Create `vite.erd.config.ts`:

```ts
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist-webview/erd",
    emptyOutDir: true,
    rollupOptions: {
      input: "src/webviews/erd/main.tsx",
      output: {
        entryFileNames: "erd.js",
        assetFileNames: "erd.[ext]",
      },
    },
  },
});
```

- [ ] **Step 3: Add scripts**

Update `package.json` scripts:

```json
{
  "compile": "tsc -p .",
  "build:webviews": "vite build --config vite.erd.config.ts",
  "package": "mkdir -p dist-vsix && npm run compile && npm run build:webviews && vsce package --allow-missing-repository --no-rewrite-relative-links --out dist-vsix/gptdba-${npm_package_version}.vsix",
  "test": "vitest run"
}
```

- [ ] **Step 4: Verify package manifest**

Run: `npm run compile`

Expected: TypeScript compilation succeeds.

- [ ] **Step 5: Commit**

Run:

```bash
git add package.json package-lock.json vite.erd.config.ts
git commit -m "Add ERD React webview build"
```

### Task 2: React Flow View Model

**Files:**
- Create: `src/webviews/erd/erdFlowModel.ts`
- Create: `test/erdFlowModel.test.ts`

- [ ] **Step 1: Write mapper tests**

Create `test/erdFlowModel.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { toErdFlowModel } from "../src/webviews/erd/erdFlowModel";
import { ErdPresentationModel } from "../src/core/erdPresentationModel";

describe("toErdFlowModel", () => {
  it("maps ERD presentation nodes and relationships to React Flow data", () => {
    const model: ErdPresentationModel = {
      centerTableId: "table:orders",
      centerTableName: "orders",
      depth: 1,
      width: 980,
      height: 640,
      tableCountText: "2 tables",
      relationshipCountText: "1 relationship",
      nodes: [
        {
          table: { id: "table:orders", schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders" },
          x: 48,
          y: 64,
          width: 372,
          height: 160,
          center: true,
          columns: [],
          keyColumns: [],
          metadata: { tableId: "table:orders", usageStatus: "inactive", tags: ["기능:주문"], updatedAt: "2026-06-22T00:00:00.000Z" },
        },
        {
          table: { id: "table:customers", schemaId: "schema:public", name: "customers", kind: "table", searchText: "customers" },
          x: 520,
          y: 64,
          width: 372,
          height: 120,
          center: false,
          columns: [],
          keyColumns: [],
        },
      ],
      edges: [
        { sourceTableId: "table:orders", targetTableId: "table:customers", x1: 420, y1: 144, x2: 520, y2: 144, label: "orders_customer_id_fkey" },
      ],
      semanticRelations: [],
    };

    const flow = toErdFlowModel(model);

    expect(flow.nodes[0]).toMatchObject({
      id: "table:orders",
      type: "table",
      position: { x: 48, y: 64 },
      data: { center: true, muted: true },
    });
    expect(flow.edges[0]).toMatchObject({
      id: "edge:table:orders->table:customers:orders_customer_id_fkey",
      source: "table:orders",
      target: "table:customers",
      label: "orders_customer_id_fkey",
    });
  });
});
```

- [ ] **Step 2: Run failing test**

Run: `npm test -- test/erdFlowModel.test.ts`

Expected: fails because `src/webviews/erd/erdFlowModel.ts` does not exist.

- [ ] **Step 3: Implement mapper**

Create `src/webviews/erd/erdFlowModel.ts`:

```ts
import type { Edge, Node } from "@xyflow/react";
import { ErdPresentationModel, ErdPresentationNode } from "../../core/erdPresentationModel";

export interface ErdTableNodeData extends Record<string, unknown> {
  table: ErdPresentationNode["table"];
  center: boolean;
  muted: boolean;
  presentation: ErdPresentationNode;
}

export interface ErdFlowModel {
  nodes: Array<Node<ErdTableNodeData, "table">>;
  edges: Edge[];
}

export function toErdFlowModel(model: ErdPresentationModel): ErdFlowModel {
  return {
    nodes: model.nodes.map((node) => ({
      id: node.table.id,
      type: "table",
      position: { x: node.x, y: node.y },
      data: {
        table: node.table,
        center: node.center,
        muted: node.metadata?.usageStatus === "inactive",
        presentation: node,
      },
      style: {
        width: node.width,
        minHeight: node.height,
      },
    })),
    edges: [
      ...model.edges.map((edge) => ({
        id: `edge:${edge.sourceTableId}->${edge.targetTableId}:${edge.label}`,
        source: edge.sourceTableId,
        target: edge.targetTableId,
        label: edge.label,
        type: "smoothstep",
      })),
      ...model.semanticRelations.map((relation) => ({
        id: `semantic:${relation.sourceTableId}->${relation.targetTableId}:${relation.label}`,
        source: relation.sourceTableId,
        target: relation.targetTableId,
        label: relation.label,
        type: "smoothstep",
        className: "semantic-edge",
      })),
    ],
  };
}
```

- [ ] **Step 4: Run mapper test**

Run: `npm test -- test/erdFlowModel.test.ts`

Expected: the mapper test passes.

- [ ] **Step 5: Commit**

Run:

```bash
git add src/webviews/erd/erdFlowModel.ts test/erdFlowModel.test.ts
git commit -m "Map ERD model to React Flow"
```

### Task 3: React ERD Webview App

**Files:**
- Create: `src/webviews/erd/main.tsx`
- Create: `src/webviews/erd/ErdApp.tsx`
- Create: `src/webviews/erd/ErdTableNode.tsx`
- Create: `src/webviews/erd/erd.css`

- [ ] **Step 1: Add React entry**

Create `src/webviews/erd/main.tsx`:

```tsx
import React from "react";
import { createRoot } from "react-dom/client";
import { ErdApp } from "./ErdApp";
import "./erd.css";
import "@xyflow/react/dist/style.css";

declare global {
  interface Window {
    __GPTDBA_ERD_MODEL__: unknown;
  }
}

createRoot(document.getElementById("root")!).render(<ErdApp model={window.__GPTDBA_ERD_MODEL__} />);
```

- [ ] **Step 2: Add React Flow app**

Create `src/webviews/erd/ErdApp.tsx`:

```tsx
import React, { useMemo } from "react";
import { Background, Controls, ReactFlow, ReactFlowProvider } from "@xyflow/react";
import { ErdPresentationModel } from "../../core/erdPresentationModel";
import { toErdFlowModel } from "./erdFlowModel";
import { ErdTableNode } from "./ErdTableNode";

const nodeTypes = { table: ErdTableNode };

export function ErdApp({ model }: { model: unknown }) {
  const erdModel = model as ErdPresentationModel;
  const flow = useMemo(() => toErdFlowModel(erdModel), [erdModel]);

  return (
    <ReactFlowProvider>
      <ReactFlow
        nodes={flow.nodes}
        edges={flow.edges}
        nodeTypes={nodeTypes}
        fitView
        minZoom={0.25}
        maxZoom={2}
        nodesDraggable
      >
        <Background />
        <Controls showInteractive={false} />
      </ReactFlow>
    </ReactFlowProvider>
  );
}
```

- [ ] **Step 3: Add table node**

Create `src/webviews/erd/ErdTableNode.tsx`:

```tsx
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
            </div>
          ))}
        </div>
      ) : null}
      <Handle type="source" position={Position.Right} />
    </section>
  );
});
```

- [ ] **Step 4: Add CSS**

Create `src/webviews/erd/erd.css`:

```css
html,
body,
#root {
  width: 100%;
  height: 100%;
  margin: 0;
}

body {
  background: var(--vscode-editor-background);
  color: var(--vscode-editor-foreground);
  font-family: var(--vscode-font-family);
}

.erd-table-node {
  width: 372px;
  overflow: hidden;
  border: 1px solid var(--vscode-panel-border);
  background: var(--vscode-editorWidget-background);
  color: var(--vscode-editor-foreground);
  font-size: 12px;
}

.erd-table-node.center {
  border-color: var(--vscode-focusBorder);
}

.erd-table-node.muted {
  opacity: 0.58;
}

.erd-table-header {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 44px;
  padding: 8px 12px;
  background: color-mix(in srgb, var(--vscode-editorWidget-background), var(--vscode-focusBorder) 16%);
  cursor: grab;
}

.erd-table-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 16px;
  font-weight: 700;
}

.erd-table-muted {
  color: var(--vscode-errorForeground);
}

.erd-table-comment,
.erd-table-tags,
.erd-column-list,
.erd-key-columns {
  padding: 0 12px;
}

.erd-table-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin: 6px 0 8px;
}

.erd-table-tags span {
  border: 1px solid var(--vscode-focusBorder);
  border-radius: 999px;
  padding: 1px 6px;
  color: var(--vscode-editor-foreground);
}

.erd-column-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) max-content;
  gap: 10px;
  padding: 4px 0;
  border-top: 1px solid color-mix(in srgb, var(--vscode-panel-border), transparent 52%);
}

.erd-column-comment {
  grid-column: 1 / -1;
  color: var(--vscode-descriptionForeground);
  font-size: 11px;
}

.erd-key-columns h3 {
  margin: 12px 0 4px;
  color: var(--vscode-descriptionForeground);
  font-size: 11px;
}

.erd-key-role {
  color: var(--vscode-charts-yellow);
  font-weight: 700;
}
```

- [ ] **Step 5: Run webview build**

Run: `npm run build:webviews`

Expected: `dist-webview/erd/erd.js` and `dist-webview/erd/erd.css` are generated.

- [ ] **Step 6: Commit**

Run:

```bash
git add src/webviews/erd dist-webview vite.erd.config.ts package.json package-lock.json
git commit -m "Add React Flow ERD app"
```

### Task 4: VS Code Webview Host

**Files:**
- Modify: `src/views/erdWebview.ts`
- Modify: `src/extension.ts`
- Modify: `test/erdWebview.test.ts`

- [ ] **Step 1: Change ERD webview API**

Update `renderErdWebviewHtml` to accept script and style URIs:

```ts
export interface ErdWebviewAssets {
  scriptUri: string;
  styleUri: string;
}

export function renderErdWebviewHtml(graph: ErdGraph, options: ErdWebviewOptions = {}, assets?: ErdWebviewAssets): string {
  const model = createErdPresentationModel(graph, options);
  const modelJson = escapeScriptJson(model);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${escapeHtml(assets?.styleUri ?? "")}">
  <title>GPTDBA ERD</title>
</head>
<body>
  <div id="root"></div>
  <script>window.__GPTDBA_ERD_MODEL__ = ${modelJson};</script>
  <script type="module" src="${escapeHtml(assets?.scriptUri ?? "")}"></script>
</body>
</html>`;
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}
```

- [ ] **Step 2: Resolve webview assets in extension**

In `openErdPanel`, resolve:

```ts
const scriptUri = panel.webview.asWebviewUri(vscodeApi.Uri.joinPath(context.extensionUri, "dist-webview", "erd", "erd.js")).toString();
const styleUri = panel.webview.asWebviewUri(vscodeApi.Uri.joinPath(context.extensionUri, "dist-webview", "erd", "erd.css")).toString();
panel.webview.html = renderErdWebviewHtml(graph, options, { scriptUri, styleUri });
```

- [ ] **Step 3: Update tests**

In `test/erdWebview.test.ts`, assert:

```ts
expect(html).toContain('<div id="root"></div>');
expect(html).toContain("window.__GPTDBA_ERD_MODEL__");
expect(html).toContain('type="module"');
expect(html).toContain("erd.js");
expect(html).toContain("erd.css");
expect(html).not.toContain("<svg");
```

- [ ] **Step 4: Run ERD tests**

Run: `npm test -- test/erdWebview.test.ts test/erdFlowModel.test.ts test/erdElkLayout.test.ts`

Expected: ERD-related tests pass.

- [ ] **Step 5: Commit**

Run:

```bash
git add src/views/erdWebview.ts src/extension.ts test/erdWebview.test.ts
git commit -m "Host React Flow ERD webview"
```

### Task 5: Verification

**Files:**
- Modify only files required by failing verification.

- [ ] **Step 1: Compile**

Run: `npm run compile`

Expected: `tsc -p .` exits with code 0.

- [ ] **Step 2: Test**

Run: `npm test`

Expected: all Vitest tests pass.

- [ ] **Step 3: Package**

Run: `npm run package`

Expected: VSIX package succeeds and includes `dist-webview/erd`.

- [ ] **Step 4: Commit final fixes**

If verification required changes, run:

```bash
git add <changed-files>
git commit -m "Verify React Flow ERD packaging"
```
