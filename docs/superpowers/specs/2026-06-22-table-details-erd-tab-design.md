# Table Details ERD Tab Design

## Goal

Show an interactive ERD inside the existing table details webview `ERD` tab.

## Selected Approach

Use the existing React Flow ERD bundle inside the table details webview. The table details extension command will build the same ERD graph data used by the standalone ERD page, pass the ERD script and style webview URIs through table-detail assets, and render an ERD host in the current `erd-panel`.

This keeps VS Code APIs in `src/extension.ts` and webview URI assembly only. Core presentation models remain IDE-neutral data structures, and the existing standalone ERD renderer remains the source of the embedded view-state shape.

## Scope

- Add ERD graph data to `TableDetailsPresentationModel`.
- Add ERD script/style asset URIs to `TableDetailsWebviewAssets`.
- Render the table details `ERD` tab with the React Flow root and serialized ERD state.
- Load ERD metadata using `ErdService.aroundTable(tableId, 1)` when opening table details.
- Preserve existing `속성`, `데이터`, `DDL`, and `History` behavior.

## Out Of Scope

- Depth switching inside the embedded table-details ERD tab.
- Node position persistence from the embedded ERD tab.
- Metadata editing from ERD nodes inside the table-details tab.
- Replacing the standalone ERD command.

## Data Flow

1. `gptdba.openTableDetails` calls `openTableDetailsWebview`.
2. `openTableDetailsWebview` creates a table details model with table metadata and an ERD graph.
3. `renderTableDetailsWebviewHtml` serializes the embedded ERD state into the `erd-panel`.
4. The existing `dist-webview/erd/erd.js` bundle mounts into the embedded root.

## Empty State

If the ERD graph cannot be built, the tab shows a compact message instead of failing the whole table details page.

## Testing

- Unit-test that the table details renderer emits the ERD host, serialized state, and ERD assets when an ERD graph is present.
- Unit-test that table details assets include ERD script/style URIs.
- Run the existing table details and ERD tests to guard the standalone page.
