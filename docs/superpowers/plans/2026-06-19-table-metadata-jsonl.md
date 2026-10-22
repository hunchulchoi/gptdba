# Table Metadata JSONL Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add editable JSONL table metadata overlays with tree and ERD edit entry points.

**Architecture:** Keep indexed database metadata immutable in `metadata.json`. Add JSONL overlay records through `JsonSemanticOverlayStore`, expose table/column edit commands in `extension.ts`, and render overlay fields in tree/ERD presentation.

**Tech Stack:** TypeScript, VS Code extension APIs, Vitest, Node `fs/promises`.

---

### Task 1: JSONL Overlay Store

**Files:**
- Modify: `src/domain/semanticOverlay.ts`
- Modify: `src/store/jsonSemanticOverlayStore.ts`
- Test: `test/jsonSemanticOverlayStore.test.ts`

- [ ] Add overlay types for table metadata, column metadata, usage status, and virtual FKs.
- [ ] Write failing tests for JSONL table/column save and legacy `semantic-overlays.json` fallback.
- [ ] Implement append-free full JSONL rewrite by loading all records, replacing the matching record, and writing one JSON object per line.
- [ ] Keep `getOverlay(profileId)` returning legacy-compatible `tableNotes`, `columnNotes`, and `semanticRelations`.

### Task 2: Tree Edit Entry Points

**Files:**
- Modify: `package.json`
- Modify: `src/views/databaseProfilesTreeDataProvider.ts`
- Modify: `src/extension.ts`
- Test: `test/databaseProfilesTreeDataProvider.test.ts`
- Test: `test/extensionManifest.test.ts`

- [ ] Add commands `gptdba.editTableMetadata`, `gptdba.editColumnMetadata`, and `gptdba.openMetadataJsonl`.
- [ ] Add context menu items for `databaseTable` and `databaseColumn`.
- [ ] Add `columnId` to tree column items.
- [ ] Register command handlers that prompt for table usage/comment/note or column comment/note and save JSONL overlay records.

### Task 3: ERD Rendering and Actions

**Files:**
- Modify: `src/core/erdPresentationModel.ts`
- Modify: `src/views/erdWebview.ts`
- Modify: `src/extension.ts`
- Test: `test/erdPresentationModel.test.ts`
- Test: `test/erdWebview.test.ts`

- [ ] Surface table metadata on ERD nodes.
- [ ] Rename/add ERD toolbar action to edit current table metadata.
- [ ] Keep virtual FK creation from ERD and save it as a JSONL `virtualForeignKey`.
- [ ] Render virtual FKs as existing dashed semantic relations.

### Task 4: Verification

**Files:**
- Existing test suite

- [ ] Run focused tests for store, tree, manifest, and ERD.
- [ ] Run `npm test`.
- [ ] Run `npm run compile`.
