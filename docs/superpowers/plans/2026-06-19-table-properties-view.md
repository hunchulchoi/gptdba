# Table Properties View Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a read-only physical table properties webview with editable semantic overlay fields.

**Architecture:** Build a pure table-details presentation model, render it in a VS Code webview, and wire a table command from the tree. Persist only overlay edits through `JsonSemanticOverlayStore`; leave database metadata and physical tables unchanged.

**Tech Stack:** TypeScript, VS Code Extension API, Vitest, existing JSON metadata and JSONL overlay stores.

---

## File Structure

- Create `src/core/tableDetailsPresentationModel.ts`: combines table, schema, columns, keys, FKs, indexes, and overlay metadata into a render-ready model.
- Create `src/views/tableDetailsWebview.ts`: renders the properties webview and posts save/statistics messages.
- Modify `src/store/metadataStore.ts` and `src/store/jsonMetadataStore.ts`: add read-only relationship lookup for table details.
- Modify `src/views/databaseProfilesTreeDataProvider.ts`: attach table open command to table rows.
- Modify `src/extension.ts`: register `gptdba.openTableDetails`, load metadata, save overlay edits, refresh tree, update panel HTML.
- Modify `package.json`: contribute command, activation event, inline table action.
- Add tests in `test/tableDetailsPresentationModel.test.ts`, `test/tableDetailsWebview.test.ts`, and extend existing metadata/tree/manifest tests.

### Task 1: Presentation Model and Store Relationships

- [ ] Write failing tests for table details model and relationship lookup.
- [ ] Run focused tests and confirm RED.
- [ ] Add model and store relationship implementation.
- [ ] Run focused tests and confirm GREEN.
- [ ] Commit.

### Task 2: Webview Renderer

- [ ] Write failing renderer tests for properties sections, editable overlay fields, and disabled statistics state.
- [ ] Run focused tests and confirm RED.
- [ ] Add `renderTableDetailsWebviewHtml`.
- [ ] Run focused tests and confirm GREEN.
- [ ] Commit.

### Task 3: VS Code Wiring

- [ ] Write failing manifest/tree tests for `gptdba.openTableDetails` and inline table action.
- [ ] Run focused tests and confirm RED.
- [ ] Wire command, tree item command, webview save messages, and refresh behavior.
- [ ] Run focused tests and compile.
- [ ] Commit.

### Task 4: Final Verification

- [ ] Run `npm test`.
- [ ] Run `npm run compile`.
- [ ] Inspect `git status --short`.
