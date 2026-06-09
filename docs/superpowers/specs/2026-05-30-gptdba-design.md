# GPTDBA VS Code Extension Design

Date: 2026-05-30
Status: MVP implemented

## Goal

GPTDBA is a VS Code extension that indexes database metadata locally and helps users search ERD context, find table and column information, draft text-to-SQL queries, and understand table impact.

The MVP should feel useful across all four workflows, but each workflow stays intentionally thin. The shared foundation is a local metadata index with adapter interfaces for databases, AI providers, and storage.

## Selected Approach

Use a VS Code extension with an internal metadata engine.

The extension owns commands, settings, and VS Code integration. The metadata engine owns database introspection, metadata normalization, local indexing, search, ERD graph traversal, SQL draft generation, and impact analysis.

This keeps the first version installable as a normal extension while preserving a clean path to later storage, DB, and AI provider changes.

## Architecture

```text
VS Code Extension
  |-- Commands / Settings
  |-- Metadata Engine
  |   |-- DbAdapter interface
  |   |-- MetadataStore interface
  |   |-- SearchService
  |   |-- ErdService
  |   |-- TextToSqlService
  |   `-- ImpactAnalysisService
  |-- AiProvider interface
  |   `-- MockAiProvider
  `-- Local Storage
      `-- JsonMetadataStore
```

The completed MVP uses input-box commands and information-message output rather than webviews. It also includes global database profile management with one active profile at a time. Richer panels remain a post-MVP extension surface.

## MVP Scope

The completed MVP includes:

- Typed connection, metadata, search, graph, SQL draft, and impact contracts.
- Global database profile management with add, list, and active-selection commands.
- Local JSON storage of normalized metadata.
- Lexical natural-language table and column search.
- Table-centered ERD neighborhood traversal over stored foreign-key metadata.
- SQL draft generation using retrieved metadata context and the `AiProvider` interface.
- Metadata-based impact recommendations from relationship neighborhoods.
- Deterministic mock AI provider behavior for local development and tests.
- PostgreSQL connection testing and first-pass metadata introspection for schemas, tables/views, and columns.
- VS Code command registration for indexing, search, ERD, SQL draft, and impact workflows.

The MVP does not include:

- Automatic SQL execution for generated SQL.
- Profile-backed indexing UI beyond the global add/list/active commands.
- Production OpenAI or Ollama provider adapters.
- PostgreSQL primary-key, foreign-key, or index introspection.
- Webview panels or tree views.
- Full graph database deployment.
- External vector database deployment.
- Cross-workspace shared metadata service.
- Query log analysis or runtime lineage.
- Deep static analysis of application source code.

## DB Support Strategy

GPTDBA starts with a database-agnostic `DbAdapter` interface.

Only one real adapter needs to be implemented in the first coding phase. Additional databases should be represented through fixtures and contract tests until their adapters are implemented.

The implemented adapter shape is:

```ts
interface DbAdapter {
  id: string;
  displayName: string;
  testConnection(profile: ConnectionProfile, password: string): Promise<ConnectionTestResult>;
  introspect(profile: ConnectionProfile, password: string): Promise<DatabaseMetadata>;
}
```

The normalized metadata model is the boundary between DB-specific SQL and the rest of the product.

## AI Provider Strategy

GPTDBA defines an `AiProvider` interface that can support OpenAI-compatible remote models, local Ollama models, or deterministic local providers.

```ts
interface AiProvider {
  id: string;
  embed(texts: string[]): Promise<number[][]>;
  complete(request: CompletionRequest): Promise<CompletionResult>;
}
```

The completed MVP wires the deterministic `MockAiProvider`. The extension manifest reserves `mock`, `openai`, and `ollama` setting values, but production OpenAI and Ollama adapters are not implemented yet.

The MVP should make AI usage explicit:

- Search can combine vector and lexical ranking in a later store/provider implementation.
- Text-to-SQL drafts must show retrieved context before presenting the SQL.
- SQL drafts are not executed automatically.

## Local Storage Strategy

Use local-first storage. The completed MVP uses `JsonMetadataStore`, which persists `metadata.json` inside the extension global storage directory.

The storage layer is abstracted behind `MetadataStore`:

```ts
interface MetadataStore {
  saveMetadata(run: IngestionRun, metadata: DatabaseMetadata): Promise<void>;
  searchEntities(query: SearchQuery): Promise<SearchResult[]>;
  getTable(tableId: string): Promise<TableMetadata | undefined>;
  getTableNeighborhood(tableId: string, depth: number): Promise<ErdGraph>;
  getImpactCandidates(tableId: string, depth: number): Promise<ImpactCandidate[]>;
}
```

GraphDB behavior is modeled through explicit metadata relationships in the store. VectorDB behavior is deferred; lexical search and deterministic mock embeddings validate the service boundaries first. Neo4j, Qdrant, pgvector, SQLite, DuckDB, or other stores can be added later through the same interface.

## Metadata Model

The minimum normalized entities are:

- `ConnectionProfile`
- `DatabaseCatalog`
- `Schema`
- `Table`
- `Column`
- `PrimaryKey`
- `ForeignKey`
- `Index`
- `TableEmbedding`
- `ColumnEmbedding`
- `IngestionRun`

Relationships are represented explicitly:

- schema contains table
- table contains column
- table has primary key
- table has index
- foreign key links source table/columns to target table/columns

Derived search text should be generated for every table and column. For example:

```text
table: public.orders
columns: id, customer_id, status, total_amount, created_at
keys: pk_orders, fk_orders_customer_id_customers_id
description: order transaction table inferred from names and relationships
```

## User Workflows

### Index Database Metadata

1. User creates or selects a connection profile.
2. User runs `GPTDBA: Index Database Metadata`.
3. Extension tests the connection.
4. Adapter introspects metadata.
5. Metadata engine normalizes and stores the result.
6. AI provider generates embeddings for table and column search text.
7. Extension shows progress, warnings, and a summary.

Indexing must support cancellation and visible progress.

### Search Tables And Columns

1. User runs a search command or opens the GPTDBA search view.
2. User enters a natural-language query.
3. SearchService combines lexical matches and vector similarity.
4. Results show tables and columns with match reasons.
5. User can open table details, ERD neighborhood, or SQL draft from a result.

### Explore ERD Around A Table

1. User selects a table from search or tree view.
2. User opens the ERD neighborhood view.
3. ErdService loads 1-hop or 2-hop related tables.
4. Webview renders nodes and FK edges.
5. User can expand from a related table.

The MVP ERD is table-centered. It is not a full database diagram renderer.

### Generate Text-To-SQL Draft

1. User enters a natural-language question.
2. SearchService retrieves likely tables and columns.
3. TextToSqlService builds a prompt from retrieved metadata.
4. AI provider returns a SQL draft and explanation.
5. Extension shows the retrieved context, SQL draft, and caveats.

The generated SQL is a draft only. The extension must not execute it automatically.

### Analyze Table Impact

1. User selects a table.
2. ImpactAnalysisService finds related tables using FK graph distance.
3. It enriches candidates with column-name similarity and search-text similarity.
4. Results are grouped by likely impact reason.

Initial impact analysis is metadata-based. It does not claim runtime lineage or application-level usage.

## VS Code Surface

Commands:

- `GPTDBA: Add Connection Profile`
- `GPTDBA: Test Connection`
- `GPTDBA: Index Database Metadata`
- `GPTDBA: Search Tables and Columns`
- `GPTDBA: Open ERD Around Table`
- `GPTDBA: Generate SQL Draft`
- `GPTDBA: Analyze Table Impact`

Views:

- Connections tree
- Metadata search panel
- Table detail panel
- ERD webview
- SQL draft panel
- Impact analysis panel

Settings:

- default AI provider
- provider model names
- embedding batch size
- local index location
- ERD default depth
- maximum indexed tables per run

Secrets:

- DB passwords
- API keys
- provider tokens

## Error Handling

Connection errors should identify the profile and adapter but avoid printing secrets.

Indexing errors should be collected per schema/table when possible. A partial index is acceptable if the run summary clearly marks warnings and failed objects.

AI provider errors should degrade gracefully:

- Metadata search can fall back to lexical search.
- Text-to-SQL should explain that SQL generation is unavailable.
- Existing indexed metadata remains usable.

Storage errors should stop the current operation and report the affected local index path.

## Security And Privacy

Sensitive values are stored in VS Code SecretStorage.

The extension should not send raw database data to AI providers. The MVP sends only metadata such as schema names, table names, column names, constraints, and inferred descriptions.

For remote AI providers, the UI should make it clear that metadata may be sent outside the local machine. Ollama can be selected for local-only AI usage.

Generated SQL is never executed automatically.

## Testing Strategy

Use fixture-first tests before relying on live databases.

Test areas:

- `DbAdapter` contract tests with metadata fixtures.
- Metadata normalization tests.
- Store save/load and graph traversal tests.
- Search ranking tests with lexical and vector mock results.
- ERD neighborhood tests for 1-hop and 2-hop traversal.
- Impact analysis tests for FK and similarity scoring.
- Prompt construction tests for text-to-SQL.
- VS Code command registration tests.

Live database tests can be added later behind optional integration test flags.

## Milestones

### Milestone 1: Extension Skeleton And Domain Model

- Scaffold VS Code extension.
- Define domain model types.
- Define `DbAdapter`, `AiProvider`, and `MetadataStore`.
- Add fixture metadata and unit tests.

### Milestone 2: Local Metadata Store

- Implement local metadata persistence.
- Store nodes and edges for schemas, tables, columns, and FKs.
- Implement table neighborhood traversal.

### Milestone 3: First Real DB Adapter

- Implement one real adapter.
- Add connection profile handling.
- Add indexing command with progress and cancellation.

### Milestone 4: Search And ERD

- Implement table/column search.
- Add table detail and ERD neighborhood UI.

### Milestone 5: AI Providers And SQL Drafts

- Implement OpenAI and Ollama provider interfaces.
- Implement embedding pipeline.
- Implement SQL draft prompt construction and result UI.

### Milestone 6: Impact Analysis

- Implement metadata-based impact candidate scoring.
- Add impact analysis panel.

## Open Decisions For Implementation Planning

- Which real DB adapter should be implemented first.
- Whether SQLite or DuckDB is better for the embedded metadata store.
- Which local vector index library is compatible with the VS Code extension runtime.
- Whether the ERD webview should use a graph library or a simple custom renderer.
- Whether connection profiles are user-global, workspace-local, or both.
