# Table Metadata JSONL Design

## Goal

GPTDBA stores user-maintained table metadata as editable JSONL and lets users update it from the Database Profiles tree, ERD webview actions, or by opening the JSONL file directly.

## Scope

The feature adds a user overlay for introspected database metadata. It does not replace `metadata.json`, which remains the indexed database snapshot. The overlay records table usage status, table comments and notes, column comments and notes, and virtual foreign keys.

## Data Model

The extension writes `table-metadata-overlays.jsonl` in global storage. Each line is one JSON object with `profileId`, `kind`, and timestamps.

Table line:

```json
{"kind":"table","profileId":"profile-1","tableId":"table:orders","usageStatus":"active","comment":"Order header","note":"Finance owner","updatedAt":"2026-06-19T00:00:00.000Z"}
```

Column line:

```json
{"kind":"column","profileId":"profile-1","columnId":"column:orders.total_amount","comment":"Gross order amount","note":"Includes tax","updatedAt":"2026-06-19T00:00:00.000Z"}
```

Virtual FK line:

```json
{"kind":"virtualForeignKey","profileId":"profile-1","id":"...","sourceTableId":"table:orders","sourceColumnId":"column:orders.customer_code","targetTableId":"table:customers","targetColumnId":"column:customers.code","label":"business customer","note":"Legacy join","createdAt":"2026-06-19T00:00:00.000Z"}
```

Usage statuses are `active`, `inactive`, and `temporary`, displayed as Korean labels `사용`, `미사용`, and `임시`.

## UX

Tree context menus expose table and column edit commands. Table editing prompts for usage status, comment, and note. Column editing prompts for comment and note. The ERD keeps navigation on table click and adds toolbar actions to edit the current table metadata and add a virtual FK. A command opens the JSONL file for direct edits.

## Compatibility

Existing `semantic-overlays.json` data is read as a fallback and mapped into the new overlay model so existing table notes and semantic relations remain visible.

## Testing

Unit tests cover JSONL read/write, legacy fallback, tree item command context, presentation labels, and ERD rendering of usage/comment/virtual FK data.
