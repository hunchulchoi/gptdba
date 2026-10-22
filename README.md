# GPTDBA

GPTDBA is a team-shared web hub for database metadata. It collects schema objects from Oracle, PostgreSQL and MariaDB, keeps user descriptions/tags/virtual FKs (overlays) apart from the collected metadata, and offers search, a React Flow ERD, DDL and permission-aware access.

한국어 README는 [README.ko.md](README.ko.md)에서 볼 수 있습니다.

## Web app status

- Layout: npm workspaces (`packages/core`, `packages/adapters`, `apps/server` Fastify, `apps/web` React + Vite). The app store is PostgreSQL with `pgvector` and `pg_trgm`. Source-database passwords are envelope-encrypted with `GPTDBA_MASTER_KEY`.
- PostgreSQL and MariaDB adapters are verified against real servers. **Oracle is unverified against a real server** (fake-driver tests and acceptance fixtures only; set `GPTDBA_TEST_ORACLE_URL` to run them). `oracledb` runs in thin mode, no Instant Client needed.
- ERD is a React Flow view with multiple saved diagrams per connection.
- Semantic search is **opt-in**: it needs `OPENAI_API_KEY`, an admin approval per connection, and can be disabled server-wide with `GPTDBA_SEMANTIC_SEARCH=off`. Lexical search always works.
- Production: one Docker image (`deploy/Dockerfile`) serves API and web app from the same origin; `compose.deploy.yaml` is the Portainer/Traefik stack. See [docs/runbooks/deploy.md](docs/runbooks/deploy.md) and [docs/runbooks/backup-restore.md](docs/runbooks/backup-restore.md). Status and handover notes: [docs/STATUS.md](docs/STATUS.md).

## VS Code extension (frozen)

Everything below describes the original VS Code extension MVP in the repository root `src/`. It is **frozen**: no new features, and it will be replaced by a thin IDE client that talks to the web API (GPTWEB-15).

The current implementation is intentionally small and service-first. It has the extension command wiring, typed metadata contracts, a local JSON metadata store, a deterministic mock AI provider, global database profile management, an Explorer sidebar view for saved database profiles, an active-profile metadata indexing flow, and the first PostgreSQL adapter contract implementation.

## MVP Capabilities

- Store normalized database metadata locally in a JSON file under the extension global storage path.
- Search indexed tables and columns with lexical natural-language terms.
- Explore a table-centered ERD neighborhood from stored foreign-key metadata in a VS Code Webview page.
- Generate SQL drafts from retrieved metadata context through the configured AI provider interface.
- Analyze likely table impact from metadata relationships.
- Browse and activate saved database profiles from the Explorer sidebar.
- Run the VS Code commands through input boxes and information messages while richer views are deferred.

## Current Implementation

The extension contributes these commands:

- `GPTDBA: Index Database Metadata`
- `GPTDBA: Add Database Profile`
- `GPTDBA: Set Active Database`
- `GPTDBA: List Database Profiles`
- `GPTDBA: Search Tables and Columns`
- `GPTDBA: Open ERD Around Table`
- `GPTDBA: Generate SQL Draft`
- `GPTDBA: Analyze Table Impact`

`GPTDBA: Add Database Profile` opens a modal Webview form for saving connection details globally, `GPTDBA: Set Active Database` chooses which profile is active, and the Explorer sidebar view shows the saved profiles so you can activate one directly.

The sidebar also exposes quick actions for adding a profile, refreshing the tree, and indexing the active database. Each profile shows its last indexed time when available, so it is easy to see which databases are stale.
The profile rows also expose context-menu actions for activating a profile, copying its connection string, and configuring index exclusions.

`GPTDBA: Index Database Metadata` now indexes the currently active database profile into the local JSON store. If no profile is active, the command asks the user to add or activate one first. The service layer and `JsonMetadataStore` already support saving and reading metadata, and tests exercise the store and service behavior with fixtures.

Index exclusions are profile-specific. Users can exclude selected tables from the last indexed snapshot and add regular expressions matched against `schema.table`, such as `^public\.tmp_` or `^audit\.`. Excluded tables and their columns, keys, indexes, and relationships are removed before metadata is stored locally.

`GPTDBA: Open ERD Around Table` opens a Webview page with an SVG ERD centered on the requested table. The page highlights the center table, shows indexed columns on each table node, and draws foreign-key relationships to nearby tables from the indexed metadata snapshot. Clicking a table node redraws the same page around that table, and the page can switch between 1-hop and 2-hop neighborhoods.

The ERD page also supports a local semantic overlay. Users can add table notes and semantic relationships that are not real database foreign keys. These overlays are stored in `semantic-overlays.json` under the extension global storage path and never modify the database schema.

A status bar item shows the active database profile and its last indexed time. Clicking it runs metadata indexing for the active profile.

Search is lexical in the JSON store today. The `AiProvider` interface includes embeddings and completion so vector ranking and production providers can be added without changing the services.

## Local Store

`JsonMetadataStore` persists one metadata snapshot to `metadata.json` in the directory passed to the store. In the VS Code extension, that directory is `context.globalStorageUri.fsPath`.

`JsonSemanticOverlayStore` persists ERD annotations and semantic relationships to `semantic-overlays.json` in the same directory. This data is profile-scoped and separate from indexed database metadata.

The JSON store is the MVP persistence choice to avoid native packaging risk. The `MetadataStore` interface preserves the path to SQLite, DuckDB, Neo4j, Qdrant, pgvector, or another backing store later.

## AI Provider

The default provider setting is `mock`:

```json
"gptdba.defaultAiProvider": "mock"
```

The current command wiring instantiates `MockAiProvider`. It returns deterministic embeddings and a deterministic SQL draft, which keeps local development and tests reproducible.

The extension manifest already reserves `openai` and `ollama` as provider setting values, but production OpenAI and Ollama adapters are not implemented in this MVP.

## PostgreSQL Adapter

PostgreSQL is the first real database adapter. `PostgresAdapter` can test a connection and introspect non-system schemas through `information_schema`.

Current PostgreSQL introspection normalizes catalogs, schemas, tables/views, and columns. Primary keys, foreign keys, and indexes remain empty in the PostgreSQL adapter output for this MVP, although the shared metadata model and fixture data include those entities for services that depend on graph relationships.

## Safety Model

Generated SQL is a draft only and is not executed automatically.

The MVP is designed around metadata, not table rows. SQL draft prompts use retrieved metadata context such as table and column names and match reasons.

Secrets such as database passwords and API keys are intended to live in VS Code SecretStorage when profile-backed connection management is added. The current PostgreSQL adapter accepts the password as a method argument and does not persist it.

Global database profiles are stored in VS Code global state and the password for each profile is stored in SecretStorage.

Remote AI providers are not wired yet. When they are added, the UI should make metadata egress explicit; local-only provider behavior can be implemented through Ollama.

## Development

Install dependencies:

```bash
npm install
```

Run tests:

```bash
npm test
```

Compile TypeScript:

```bash
npm run compile
```

Watch TypeScript during development:

```bash
npm run watch
```

## Project Shape

- `src/domain/types.ts`: normalized metadata, graph, search, AI, and connection types.
- `src/store/jsonMetadataStore.ts`: local JSON persistence and lexical search.
- `src/store/jsonSemanticOverlayStore.ts`: local ERD notes and semantic relationship overlays.
- `src/services/*`: search, ERD, SQL draft, and impact services.
- `src/services/databaseIndexingService.ts`: active-profile metadata indexing flow.
- `src/services/databaseStatusBar.ts`: status bar label formatting for the active database profile.
- `src/ai/mockAiProvider.ts`: deterministic provider for tests and local development.
- `src/adapters/postgresAdapter.ts`: first PostgreSQL adapter.
- `src/profiles/databaseProfiles.ts`: global database profile storage and active profile selection.
- `src/views/erdWebview.ts`: SVG ERD Webview rendering.
- `src/extension.ts`: VS Code activation and command registration.
- `test/*.test.ts`: focused Vitest coverage for the domain, store, services, adapter, and command handlers.
