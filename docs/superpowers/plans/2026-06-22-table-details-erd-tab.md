# Table Details ERD Tab Implementation Plan

**For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an interactive React Flow ERD to the table details `ERD` tab.

**Architecture:** Reuse the existing standalone ERD bundle by serializing a compatible ERD view state from the table details webview. Keep graph creation in `src/extension.ts`; keep `src/core/tableDetailsPresentationModel.ts` IDE-neutral; keep webview markup in `src/views/tableDetailsWebview.ts`.

**Tech Stack:** TypeScript, VS Code Webview API, Vitest, existing React Flow ERD bundle in `dist-webview/erd`.

---

### Task 1: Add Embedded ERD Data To Table Details Model

**Files:**
- Modify: `src/core/tableDetailsPresentationModel.ts`
- Test: `test/tableDetailsPresentationModel.test.ts`

- [ ] **Step 1: Write failing test**

Add an assertion that a provided ERD graph is carried through the table details model:

```ts
expect(model.erd?.graph.centerTableId).toBe("table:orders");
expect(model.erd?.depth).toBe(1);
```

- [ ] **Step 2: Run test verify fails**

Run:

```bash
npm test -- test/tableDetailsPresentationModel.test.ts
```

Expected: FAIL because `model.erd` is not defined.

- [ ] **Step 3: Implement minimal model field**

Add optional `erd` input and output fields:

```ts
erd?: {
  graph: ErdGraph;
  depth: 1 | 2;
};
```

- [ ] **Step 4: Run test verify passes**

Run:

```bash
npm test -- test/tableDetailsPresentationModel.test.ts
```

Expected: PASS.

### Task 2: Render Embedded ERD Tab Host

**Files:**
- Modify: `src/views/tableDetailsWebview.ts`
- Test: `test/tableDetailsWebview.test.ts`

- [ ] **Step 1: Write failing test**

Assert that the HTML includes the ERD root, serialized ERD state, and ERD bundle assets:

```ts
expect(html).toContain('<div id="erd-root"');
expect(html).toContain("window.__GPTDBA_ERD_MODEL__");
expect(html).toContain("vscode-resource:/dist-webview/erd/erd.js");
expect(html).toContain("vscode-resource:/dist-webview/erd/erd.css");
```

- [ ] **Step 2: Run test verify fails**

Run:

```bash
npm test -- test/tableDetailsWebview.test.ts
```

Expected: FAIL because the tab still renders a placeholder.

- [ ] **Step 3: Implement minimal renderer changes**

Add ERD assets to `TableDetailsWebviewAssets`, render the ERD root when `model.erd` exists, and include the existing ERD script/style URIs.

- [ ] **Step 4: Run test verify passes**

Run:

```bash
npm test -- test/tableDetailsWebview.test.ts
```

Expected: PASS.

### Task 3: Wire ERD Graph Into Table Details Command

**Files:**
- Modify: `src/extension.ts`
- Test: `test/tableDetailsWebview.test.ts`

- [ ] **Step 1: Write failing test**

Add a renderer-level asset test for `tableDetailsWebviewAssets` if exportable, or assert via webview HTML rendering that ERD assets are accepted.

- [ ] **Step 2: Run test verify fails**

Run:

```bash
npm test -- test/tableDetailsWebview.test.ts
```

Expected: FAIL before assets support exists.

- [ ] **Step 3: Implement extension wiring**

Pass `ErdService` into `openTableDetailsWebview`, build `erdService.aroundTable(tableId, 1)`, and include ERD script/style URIs from `dist-webview/erd`.

- [ ] **Step 4: Run focused tests**

Run:

```bash
npm test -- test/tableDetailsPresentationModel.test.ts test/tableDetailsWebview.test.ts test/erdWebview.test.ts
```

Expected: PASS.

### Task 4: Verify And Commit

**Files:**
- Check: all modified files

- [ ] **Step 1: Run full test suite**

Run:

```bash
npm test
```

Expected: PASS.

- [ ] **Step 2: Run package build**

Run:

```bash
npm run package
```

Expected: PASS.

- [ ] **Step 3: Commit implementation checkpoint**

Run:

```bash
git add docs/superpowers/specs/2026-06-22-table-details-erd-tab-design.md docs/superpowers/plans/2026-06-22-table-details-erd-tab.md src/core/tableDetailsPresentationModel.ts src/views/tableDetailsWebview.ts src/extension.ts test/tableDetailsPresentationModel.test.ts test/tableDetailsWebview.test.ts
git commit -m "feat: add table details ERD tab"
```
