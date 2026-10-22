# Table Details Virtual FKs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Show overlay-backed virtual foreign keys in the table details view.

**Architecture:** Keep physical database metadata unchanged. Merge `SemanticOverlay.virtualForeignKeys` into `TableDetailsPresentationModel.relationships`, and include virtual source columns in the existing FK column role calculation.

**Tech Stack:** TypeScript, Vitest, existing table details presentation model and webview renderer.

---

### Task 1: Presentation Model

**Files:**
- Modify: `src/core/tableDetailsPresentationModel.ts`
- Test: `test/tableDetailsPresentationModel.test.ts`

- [ ] **Step 1: Write the failing test**

Add a virtual FK from `orders.total_amount` to `products.id` in the overlay. Expect `total_amount` to show `FK` and Relationships to include `Virtual FK: orders.total_amount -> products.id`.

- [ ] **Step 2: Run test to verify it fails**

Run: `rtk npm test -- test/tableDetailsPresentationModel.test.ts`

Expected: FAIL because virtual FKs are not included yet.

- [ ] **Step 3: Write minimal implementation**

In `createTableDetailsPresentationModel`, filter virtual FKs where the current table is source or target. Add their source columns to the FK role set. Append virtual FK relationship rows after physical FK rows.

- [ ] **Step 4: Run test to verify it passes**

Run: `rtk npm test -- test/tableDetailsPresentationModel.test.ts`

Expected: PASS.

### Task 2: Webview Rendering

**Files:**
- Test: `test/tableDetailsWebview.test.ts`

- [ ] **Step 1: Write the failing test**

Add a virtual FK relationship to the sample model and expect the escaped relationship text in the rendered HTML.

- [ ] **Step 2: Run test to verify it fails if renderer misses it**

Run: `rtk npm test -- test/tableDetailsWebview.test.ts`

Expected: PASS if the generic relationship renderer already supports it; otherwise FAIL and update renderer minimally.

### Task 3: Verification and Commit

**Files:**
- Verify all touched files.

- [ ] **Step 1: Run full tests**

Run: `rtk npm test`

Expected: all tests pass.

- [ ] **Step 2: Run compile**

Run: `rtk npm run compile`

Expected: TypeScript compile succeeds.

- [ ] **Step 3: Commit**

Stage only touched files and commit with message `Show virtual FKs in table details`.
