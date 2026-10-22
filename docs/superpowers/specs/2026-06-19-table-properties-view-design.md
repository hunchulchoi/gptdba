# Table Properties View Design

## Goal

Open a table properties view from the database tree and let users inspect table metadata, columns, keys, relationships, and user-maintained notes without modifying the physical database table.

## Scope

This checkpoint builds only the Properties experience. Data browsing and full ERD tabs remain out of scope. The view can reserve inactive areas for later tabs, but only the properties content must work.

## Entry Points

- Selecting a table tree item opens `gptdba.openTableDetails`.
- An inline tree action next to table items also opens the same command, so users still have a clear button if double-click behavior is inconsistent in the VS Code tree.
- The existing quick input metadata edit command can remain, but the new view becomes the richer editing surface.

## Properties Content

The properties view shows:

- Table identity: schema id, table id, name, kind, row count, database comment, indexed metadata source.
- User metadata: usage status, comment, note, tags.
- Columns: name, ordinal, data type, nullable flag, key role, database comment, user comment, user note, personal-info flag, encrypted flag.
- Keys and relationships: primary-key columns, foreign-key source and target summaries.
- Indexes: name, unique flag, indexed columns.
- Statistics: not loaded automatically. The section shows a `Load statistics` button and an unavailable state until a future adapter-backed statistics provider exists.

Triggers are intentionally omitted from this checkpoint. They require new metadata types and adapter collection support.

## Editing Rules

The view edits only semantic overlay data:

- Table fields: `usageStatus`, `comment`, `note`, `tags`.
- Column fields: `comment`, `note`, `personalInfo`, `encrypted`.

Saving writes to `JsonSemanticOverlayStore` JSONL records. The stored database metadata in `metadata.json` and the real database table remain unchanged.

## Architecture

- Add a pure presentation model in `src/core/tableDetailsPresentationModel.ts`.
- Add a webview renderer in `src/views/tableDetailsWebview.ts`.
- Extend `MetadataStore` with relationship helpers needed by the view while keeping the implementation read-only.
- Wire a new `gptdba.openTableDetails` command in `src/extension.ts`.
- Add manifest contributions for activation and inline table action.

## Error Handling

- If metadata is missing, reuse the first-run guidance message.
- If a table no longer exists, show a clear warning and do not open the panel.
- If a save message is malformed, ignore it in the webview handler.

## Testing

Use Vitest for presentation model, webview rendering, metadata store relationship helpers, and manifest contribution behavior. Compile with `npm run compile`.
