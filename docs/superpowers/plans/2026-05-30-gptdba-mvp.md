# GPTDBA MVP Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the first VS Code extension MVP for local database metadata indexing, table/column search, ERD neighborhood exploration, SQL draft generation, and table impact analysis.

**Architecture:** Create a TypeScript VS Code extension with a small internal metadata engine. The engine is split into database adapters, local metadata storage, AI providers, and services for search, ERD, SQL drafting, and impact analysis. PostgreSQL is the first real adapter; other databases are supported later through the same `DbAdapter` contract.

**Tech Stack:** TypeScript, VS Code Extension API, Vitest, PostgreSQL `pg`, local JSON store for MVP persistence, deterministic in-memory vector scoring for tests, optional OpenAI/Ollama provider adapters behind interfaces.

**Kanban:** Before starting any task, check `docs/superpowers/plans/kanban.md`. Move new, active, and completed work through `Backlog`, `In Progress`, and `Done`. After code changes, record the result in the related task file.

---

## File Structure

- `package.json`: extension manifest, commands, scripts, dependencies.
- `tsconfig.json`: TypeScript compiler settings.
- `vitest.config.ts`: unit test configuration.
- `src/extension.ts`: extension activation, command registration, VS Code wiring.
- `src/domain/types.ts`: normalized metadata, graph, search, AI, and connection types.
- `src/adapters/dbAdapter.ts`: database adapter contract.
- `src/adapters/postgresAdapter.ts`: first real metadata introspection adapter.
- `src/ai/aiProvider.ts`: AI provider contract.
- `src/ai/mockAiProvider.ts`: deterministic provider for tests and local development fallback.
- `src/store/metadataStore.ts`: metadata store contract.
- `src/store/jsonMetadataStore.ts`: local MVP metadata persistence.
- `src/services/searchService.ts`: lexical/vector table and column search.
- `src/services/erdService.ts`: table-centered graph traversal.
- `src/services/textToSqlService.ts`: prompt construction and SQL draft generation.
- `src/services/impactAnalysisService.ts`: metadata-based impact ranking.
- `src/fixtures/sampleMetadata.ts`: stable metadata fixture.
- `test/*.test.ts`: focused unit tests for each service and adapter contract.

## Task 1: Project Skeleton And Domain Types

**Files:**
- Create: `package.json`
- Create: `tsconfig.json`
- Create: `vitest.config.ts`
- Create: `src/domain/types.ts`
- Create: `src/fixtures/sampleMetadata.ts`
- Test: `test/domainTypes.test.ts`

- [x] **Step 1: Write the domain fixture test**

Create `test/domainTypes.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";

describe("sampleMetadata", () => {
  it("contains tables, columns, and foreign keys for search and graph tests", () => {
    expect(sampleMetadata.schemas).toHaveLength(1);
    expect(sampleMetadata.tables.map((table) => table.name)).toEqual([
      "customers",
      "orders",
      "order_items",
      "products",
    ]);
    expect(sampleMetadata.columns.some((column) => column.name === "customer_id")).toBe(true);
    expect(sampleMetadata.foreignKeys).toHaveLength(3);
  });
});
```

- [x] **Step 2: Add package and TypeScript configuration**

Create `package.json`:

```json
{
  "name": "gptdba",
  "displayName": "GPTDBA",
  "description": "Local database metadata search, ERD context, SQL drafts, and impact analysis for VS Code.",
  "version": "0.0.1",
  "private": true,
  "engines": {
    "vscode": "^1.90.0"
  },
  "categories": ["Other"],
  "activationEvents": [
    "onCommand:gptdba.searchTablesAndColumns",
    "onCommand:gptdba.openErdAroundTable",
    "onCommand:gptdba.generateSqlDraft",
    "onCommand:gptdba.analyzeTableImpact",
    "onCommand:gptdba.indexDatabaseMetadata"
  ],
  "main": "./dist/extension.js",
  "contributes": {
    "commands": [
      { "command": "gptdba.indexDatabaseMetadata", "title": "GPTDBA: Index Database Metadata" },
      { "command": "gptdba.searchTablesAndColumns", "title": "GPTDBA: Search Tables and Columns" },
      { "command": "gptdba.openErdAroundTable", "title": "GPTDBA: Open ERD Around Table" },
      { "command": "gptdba.generateSqlDraft", "title": "GPTDBA: Generate SQL Draft" },
      { "command": "gptdba.analyzeTableImpact", "title": "GPTDBA: Analyze Table Impact" }
    ],
    "configuration": {
      "title": "GPTDBA",
      "properties": {
        "gptdba.defaultAiProvider": {
          "type": "string",
          "default": "mock",
          "enum": ["mock", "openai", "ollama"],
          "description": "Default AI provider for embeddings and SQL draft generation."
        },
        "gptdba.erdDefaultDepth": {
          "type": "number",
          "default": 1,
          "minimum": 1,
          "maximum": 2,
          "description": "Default ERD relationship depth."
        }
      }
    }
  },
  "scripts": {
    "compile": "tsc -p .",
    "test": "vitest run",
    "watch": "tsc -watch -p ."
  },
  "devDependencies": {
    "@types/node": "^20.14.0",
    "@types/vscode": "^1.90.0",
    "typescript": "^5.4.0",
    "vitest": "^1.6.0"
  },
  "dependencies": {
    "pg": "^8.11.5"
  }
}
```

Create `tsconfig.json`:

```json
{
  "compilerOptions": {
    "module": "commonjs",
    "target": "ES2022",
    "lib": ["ES2022"],
    "outDir": "dist",
    "rootDir": ".",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "sourceMap": true
  },
  "include": ["src", "test", "vitest.config.ts"]
}
```

Create `vitest.config.ts`:

```ts
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
});
```

- [x] **Step 3: Add domain types and fixture**

Create `src/domain/types.ts`:

```ts
export interface ConnectionProfile {
  id: string;
  name: string;
  adapterId: string;
  host: string;
  port: number;
  database: string;
  username: string;
}

export interface ConnectionTestResult {
  ok: boolean;
  message: string;
}

export interface DatabaseMetadata {
  catalog: DatabaseCatalog;
  schemas: SchemaMetadata[];
  tables: TableMetadata[];
  columns: ColumnMetadata[];
  primaryKeys: PrimaryKeyMetadata[];
  foreignKeys: ForeignKeyMetadata[];
  indexes: IndexMetadata[];
}

export interface DatabaseCatalog {
  id: string;
  name: string;
}

export interface SchemaMetadata {
  id: string;
  catalogId: string;
  name: string;
}

export interface TableMetadata {
  id: string;
  schemaId: string;
  name: string;
  kind: "table" | "view";
  searchText: string;
}

export interface ColumnMetadata {
  id: string;
  tableId: string;
  name: string;
  ordinal: number;
  dataType: string;
  nullable: boolean;
  searchText: string;
}

export interface PrimaryKeyMetadata {
  id: string;
  tableId: string;
  columnIds: string[];
  name: string;
}

export interface ForeignKeyMetadata {
  id: string;
  name: string;
  sourceTableId: string;
  sourceColumnIds: string[];
  targetTableId: string;
  targetColumnIds: string[];
}

export interface IndexMetadata {
  id: string;
  tableId: string;
  name: string;
  unique: boolean;
  columnIds: string[];
}

export interface SearchQuery {
  text: string;
  limit: number;
}

export interface SearchResult {
  entityId: string;
  entityType: "table" | "column";
  label: string;
  score: number;
  reason: string;
}

export interface ErdGraph {
  centerTableId: string;
  nodes: TableMetadata[];
  edges: ForeignKeyMetadata[];
}

export interface CompletionRequest {
  prompt: string;
}

export interface CompletionResult {
  text: string;
}

export interface SqlDraft {
  sql: string;
  explanation: string;
  context: SearchResult[];
}

export interface ImpactCandidate {
  tableId: string;
  tableName: string;
  score: number;
  reasons: string[];
}
```

Create `src/fixtures/sampleMetadata.ts`:

```ts
import { DatabaseMetadata } from "../domain/types";

export const sampleMetadata: DatabaseMetadata = {
  catalog: { id: "catalog:shop", name: "shop" },
  schemas: [{ id: "schema:public", catalogId: "catalog:shop", name: "public" }],
  tables: [
    { id: "table:customers", schemaId: "schema:public", name: "customers", kind: "table", searchText: "customers users members email status" },
    { id: "table:orders", schemaId: "schema:public", name: "orders", kind: "table", searchText: "orders purchases customer status total amount" },
    { id: "table:order_items", schemaId: "schema:public", name: "order_items", kind: "table", searchText: "order items products quantity unit price" },
    { id: "table:products", schemaId: "schema:public", name: "products", kind: "table", searchText: "products catalog sku price inventory" }
  ],
  columns: [
    { id: "column:customers.id", tableId: "table:customers", name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "customers id primary key" },
    { id: "column:customers.email", tableId: "table:customers", name: "email", ordinal: 2, dataType: "text", nullable: false, searchText: "customer email address" },
    { id: "column:orders.id", tableId: "table:orders", name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "orders id primary key" },
    { id: "column:orders.customer_id", tableId: "table:orders", name: "customer_id", ordinal: 2, dataType: "integer", nullable: false, searchText: "orders customer foreign key" },
    { id: "column:orders.total_amount", tableId: "table:orders", name: "total_amount", ordinal: 3, dataType: "numeric", nullable: false, searchText: "order total amount money" },
    { id: "column:order_items.order_id", tableId: "table:order_items", name: "order_id", ordinal: 1, dataType: "integer", nullable: false, searchText: "order items order foreign key" },
    { id: "column:order_items.product_id", tableId: "table:order_items", name: "product_id", ordinal: 2, dataType: "integer", nullable: false, searchText: "order items product foreign key" },
    { id: "column:products.id", tableId: "table:products", name: "id", ordinal: 1, dataType: "integer", nullable: false, searchText: "products id primary key" }
  ],
  primaryKeys: [
    { id: "pk:customers", tableId: "table:customers", columnIds: ["column:customers.id"], name: "customers_pkey" },
    { id: "pk:orders", tableId: "table:orders", columnIds: ["column:orders.id"], name: "orders_pkey" },
    { id: "pk:products", tableId: "table:products", columnIds: ["column:products.id"], name: "products_pkey" }
  ],
  foreignKeys: [
    { id: "fk:orders.customers", name: "orders_customer_id_fkey", sourceTableId: "table:orders", sourceColumnIds: ["column:orders.customer_id"], targetTableId: "table:customers", targetColumnIds: ["column:customers.id"] },
    { id: "fk:order_items.orders", name: "order_items_order_id_fkey", sourceTableId: "table:order_items", sourceColumnIds: ["column:order_items.order_id"], targetTableId: "table:orders", targetColumnIds: ["column:orders.id"] },
    { id: "fk:order_items.products", name: "order_items_product_id_fkey", sourceTableId: "table:order_items", sourceColumnIds: ["column:order_items.product_id"], targetTableId: "table:products", targetColumnIds: ["column:products.id"] }
  ],
  indexes: []
};
```

- [x] **Step 4: Run the test and confirm the skeleton compiles**

Run:

```bash
npm install
npm test -- test/domainTypes.test.ts
npm run compile
```

Expected: the fixture test passes and TypeScript compilation succeeds.

- [x] **Step 5: Commit**

```bash
git add package.json package-lock.json tsconfig.json vitest.config.ts src/domain/types.ts src/fixtures/sampleMetadata.ts test/domainTypes.test.ts
git commit -m "feat: add extension skeleton and metadata domain"
```

### Task 1 Result

Implemented the project skeleton, domain metadata types, stable sample metadata fixture, and fixture test. Follow-up code review fix added a minimal `src/extension.ts` runtime entry and narrowed `tsconfig.json` so `npm run compile` emits extension runtime files under `dist` without compiling tests or Vitest config. `npm install`, `npm test -- test/domainTypes.test.ts`, and `npm run compile` completed successfully; commit was skipped because this directory does not contain a `.git` repository.

## Task 2: Metadata Store And Graph Traversal

**Files:**
- Create: `src/store/metadataStore.ts`
- Create: `src/store/jsonMetadataStore.ts`
- Test: `test/jsonMetadataStore.test.ts`

- [x] **Step 1: Write store tests**

Create `test/jsonMetadataStore.test.ts`:

```ts
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { JsonMetadataStore } from "../src/store/jsonMetadataStore";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gptdba-store-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("JsonMetadataStore", () => {
  it("saves metadata and loads a table by id", async () => {
    const store = new JsonMetadataStore(dir);
    await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);

    await expect(store.getTable("table:orders")).resolves.toMatchObject({ name: "orders" });
  });

  it("returns a one-hop table neighborhood", async () => {
    const store = new JsonMetadataStore(dir);
    await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);

    const graph = await store.getTableNeighborhood("table:orders", 1);

    expect(graph.nodes.map((node) => node.name).sort()).toEqual(["customers", "order_items", "orders"]);
    expect(graph.edges.map((edge) => edge.name).sort()).toEqual(["order_items_order_id_fkey", "orders_customer_id_fkey"]);
  });
});
```

- [x] **Step 2: Define the store contract**

Create `src/store/metadataStore.ts`:

```ts
import { DatabaseMetadata, ErdGraph, ImpactCandidate, SearchQuery, SearchResult, TableMetadata } from "../domain/types";

export interface IngestionRun {
  id: string;
  startedAt: string;
  completedAt?: string;
  warnings?: string[];
}

export interface MetadataStore {
  saveMetadata(run: IngestionRun, metadata: DatabaseMetadata): Promise<void>;
  searchEntities(query: SearchQuery): Promise<SearchResult[]>;
  getTable(tableId: string): Promise<TableMetadata | undefined>;
  getTableNeighborhood(tableId: string, depth: number): Promise<ErdGraph>;
  getImpactCandidates(tableId: string, depth: number): Promise<ImpactCandidate[]>;
}
```

- [x] **Step 3: Implement JSON metadata store**

Create `src/store/jsonMetadataStore.ts`:

```ts
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseMetadata, ErdGraph, ImpactCandidate, SearchQuery, SearchResult, TableMetadata } from "../domain/types";
import { IngestionRun, MetadataStore } from "./metadataStore";

interface StoredMetadata {
  run: IngestionRun;
  metadata: DatabaseMetadata;
}

export class JsonMetadataStore implements MetadataStore {
  private readonly filePath: string;

  constructor(private readonly directory: string) {
    this.filePath = join(directory, "metadata.json");
  }

  async saveMetadata(run: IngestionRun, metadata: DatabaseMetadata): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    const stored: StoredMetadata = {
      run: { ...run, completedAt: run.completedAt ?? new Date().toISOString() },
      metadata,
    };
    await writeFile(this.filePath, JSON.stringify(stored, null, 2), "utf8");
  }

  async searchEntities(query: SearchQuery): Promise<SearchResult[]> {
    const { metadata } = await this.load();
    const text = query.text.toLowerCase();
    const tableResults = metadata.tables
      .map((table) => scoreEntity(table.id, "table", table.name, table.searchText, text))
      .filter((result) => result.score > 0);
    const columnResults = metadata.columns
      .map((column) => scoreEntity(column.id, "column", column.name, column.searchText, text))
      .filter((result) => result.score > 0);
    return [...tableResults, ...columnResults].sort((a, b) => b.score - a.score).slice(0, query.limit);
  }

  async getTable(tableId: string): Promise<TableMetadata | undefined> {
    const { metadata } = await this.load();
    return metadata.tables.find((table) => table.id === tableId);
  }

  async getTableNeighborhood(tableId: string, depth: number): Promise<ErdGraph> {
    const { metadata } = await this.load();
    const visited = new Set<string>([tableId]);
    let frontier = new Set<string>([tableId]);
    const edges = new Map<string, typeof metadata.foreignKeys[number]>();

    for (let level = 0; level < depth; level += 1) {
      const next = new Set<string>();
      for (const edge of metadata.foreignKeys) {
        if (frontier.has(edge.sourceTableId) || frontier.has(edge.targetTableId)) {
          edges.set(edge.id, edge);
          if (!visited.has(edge.sourceTableId)) next.add(edge.sourceTableId);
          if (!visited.has(edge.targetTableId)) next.add(edge.targetTableId);
        }
      }
      for (const id of next) visited.add(id);
      frontier = next;
    }

    return {
      centerTableId: tableId,
      nodes: metadata.tables.filter((table) => visited.has(table.id)),
      edges: [...edges.values()],
    };
  }

  async getImpactCandidates(tableId: string, depth: number): Promise<ImpactCandidate[]> {
    const graph = await this.getTableNeighborhood(tableId, depth);
    return graph.nodes
      .filter((node) => node.id !== tableId)
      .map((node) => ({
        tableId: node.id,
        tableName: node.name,
        score: graph.edges.some((edge) => edge.sourceTableId === node.id || edge.targetTableId === node.id) ? 10 : 5,
        reasons: ["Related by foreign-key graph distance"],
      }))
      .sort((a, b) => b.score - a.score);
  }

  private async load(): Promise<StoredMetadata> {
    return JSON.parse(await readFile(this.filePath, "utf8")) as StoredMetadata;
  }
}

function scoreEntity(entityId: string, entityType: "table" | "column", label: string, searchText: string, query: string): SearchResult {
  const haystack = `${label} ${searchText}`.toLowerCase();
  const terms = query.split(/\s+/).filter(Boolean);
  const matches = terms.filter((term) => haystack.includes(term)).length;
  return {
    entityId,
    entityType,
    label,
    score: matches,
    reason: matches > 0 ? `Matched ${matches} search term(s)` : "No lexical match",
  };
}
```

- [x] **Step 4: Run store tests**

Run:

```bash
npm test -- test/jsonMetadataStore.test.ts
```

Expected: both store tests pass.

- [x] **Step 5: Commit**

```bash
git add src/store/metadataStore.ts src/store/jsonMetadataStore.ts test/jsonMetadataStore.test.ts
git commit -m "feat: add local metadata store"
```

### Task 2 Result

Implemented the metadata store contract, local JSON metadata persistence, lexical entity search, table lookup, foreign-key neighborhood traversal, and graph-based impact candidates. Added focused JSON store tests and verified `npm test -- test/jsonMetadataStore.test.ts` plus `npm run compile`; commit was skipped because this directory does not contain a `.git` repository.

## Task 3: Search, ERD, SQL Draft, And Impact Services

**Files:**
- Create: `src/ai/aiProvider.ts`
- Create: `src/ai/mockAiProvider.ts`
- Create: `src/services/searchService.ts`
- Create: `src/services/erdService.ts`
- Create: `src/services/textToSqlService.ts`
- Create: `src/services/impactAnalysisService.ts`
- Test: `test/services.test.ts`

- [x] **Step 1: Write service tests**

Create `test/services.test.ts`:

```ts
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MockAiProvider } from "../src/ai/mockAiProvider";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { ErdService } from "../src/services/erdService";
import { ImpactAnalysisService } from "../src/services/impactAnalysisService";
import { SearchService } from "../src/services/searchService";
import { TextToSqlService } from "../src/services/textToSqlService";
import { JsonMetadataStore } from "../src/store/jsonMetadataStore";

let dir: string;
let store: JsonMetadataStore;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "gptdba-services-"));
  store = new JsonMetadataStore(dir);
  await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("services", () => {
  it("searches tables and columns by natural-language terms", async () => {
    const service = new SearchService(store);
    const results = await service.search("order amount", 5);
    expect(results[0].label).toBe("orders");
    expect(results.some((result) => result.label === "total_amount")).toBe(true);
  });

  it("loads ERD neighborhood around a table", async () => {
    const service = new ErdService(store);
    const graph = await service.aroundTable("table:orders", 1);
    expect(graph.nodes.map((node) => node.name).sort()).toEqual(["customers", "order_items", "orders"]);
  });

  it("generates a SQL draft with retrieved context", async () => {
    const search = new SearchService(store);
    const service = new TextToSqlService(search, new MockAiProvider());
    const draft = await service.generateDraft("order total by customer");
    expect(draft.context.length).toBeGreaterThan(0);
    expect(draft.sql).toContain("select");
  });

  it("ranks impact candidates from graph relationships", async () => {
    const service = new ImpactAnalysisService(store);
    const candidates = await service.analyze("table:orders", 1);
    expect(candidates.map((candidate) => candidate.tableName).sort()).toEqual(["customers", "order_items"]);
  });
});
```

- [x] **Step 2: Add AI provider contract and mock**

Create `src/ai/aiProvider.ts`:

```ts
import { CompletionRequest, CompletionResult } from "../domain/types";

export interface AiProvider {
  id: string;
  embed(texts: string[]): Promise<number[][]>;
  complete(request: CompletionRequest): Promise<CompletionResult>;
}
```

Create `src/ai/mockAiProvider.ts`:

```ts
import { AiProvider } from "./aiProvider";
import { CompletionRequest, CompletionResult } from "../domain/types";

export class MockAiProvider implements AiProvider {
  readonly id = "mock";

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => [text.length, countVowels(text), text.split(/\s+/).filter(Boolean).length]);
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    return {
      text: [
        "select",
        "  c.id as customer_id,",
        "  sum(o.total_amount) as total_amount",
        "from customers c",
        "join orders o on o.customer_id = c.id",
        "group by c.id;",
        "",
        "-- Context used:",
        request.prompt.slice(0, 200),
      ].join("\n"),
    };
  }
}

function countVowels(text: string): number {
  return (text.match(/[aeiou]/gi) ?? []).length;
}
```

- [x] **Step 3: Implement services**

Create `src/services/searchService.ts`:

```ts
import { SearchResult } from "../domain/types";
import { MetadataStore } from "../store/metadataStore";

export class SearchService {
  constructor(private readonly store: MetadataStore) {}

  async search(text: string, limit = 10): Promise<SearchResult[]> {
    return this.store.searchEntities({ text, limit });
  }
}
```

Create `src/services/erdService.ts`:

```ts
import { ErdGraph } from "../domain/types";
import { MetadataStore } from "../store/metadataStore";

export class ErdService {
  constructor(private readonly store: MetadataStore) {}

  async aroundTable(tableId: string, depth = 1): Promise<ErdGraph> {
    return this.store.getTableNeighborhood(tableId, depth);
  }
}
```

Create `src/services/textToSqlService.ts`:

```ts
import { AiProvider } from "../ai/aiProvider";
import { SqlDraft } from "../domain/types";
import { SearchService } from "./searchService";

export class TextToSqlService {
  constructor(
    private readonly searchService: SearchService,
    private readonly aiProvider: AiProvider,
  ) {}

  async generateDraft(question: string): Promise<SqlDraft> {
    const context = await this.searchService.search(question, 8);
    const prompt = [
      "You are drafting SQL from database metadata.",
      "Return a read-only SQL draft. Do not claim it was executed.",
      `Question: ${question}`,
      "Retrieved context:",
      ...context.map((result) => `- ${result.entityType} ${result.label}: ${result.reason}`),
    ].join("\n");
    const completion = await this.aiProvider.complete({ prompt });
    return {
      sql: completion.text,
      explanation: "Draft generated from retrieved metadata context. Review before running.",
      context,
    };
  }
}
```

Create `src/services/impactAnalysisService.ts`:

```ts
import { ImpactCandidate } from "../domain/types";
import { MetadataStore } from "../store/metadataStore";

export class ImpactAnalysisService {
  constructor(private readonly store: MetadataStore) {}

  async analyze(tableId: string, depth = 1): Promise<ImpactCandidate[]> {
    return this.store.getImpactCandidates(tableId, depth);
  }
}
```

- [x] **Step 4: Run service tests**

Run:

```bash
npm test -- test/services.test.ts
```

Expected: all four service tests pass.

- [x] **Step 5: Commit**

```bash
git add src/ai src/services test/services.test.ts
git commit -m "feat: add metadata services"
```

### Task 3 Result

- Added service tests for search, ERD neighborhood lookup, SQL draft generation, and impact candidate ranking.
- Added the AI provider contract, deterministic mock provider, and thin service classes over the metadata store.
- Verified with `npm test -- test/services.test.ts` and `npm run compile`.
- Commit step intentionally skipped because this workspace has no `.git` repository.

## Task 4: PostgreSQL Adapter Contract

**Files:**
- Create: `src/adapters/dbAdapter.ts`
- Create: `src/adapters/postgresAdapter.ts`
- Test: `test/postgresAdapter.test.ts`

- [x] **Step 1: Write adapter normalization test without a live DB**

Create `test/postgresAdapter.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { normalizePostgresMetadataRows } from "../src/adapters/postgresAdapter";

describe("normalizePostgresMetadataRows", () => {
  it("normalizes PostgreSQL metadata rows into database metadata", () => {
    const metadata = normalizePostgresMetadataRows("shop", [
      {
        table_schema: "public",
        table_name: "orders",
        table_type: "BASE TABLE",
        column_name: "id",
        ordinal_position: 1,
        data_type: "integer",
        is_nullable: "NO",
      },
      {
        table_schema: "public",
        table_name: "orders",
        table_type: "BASE TABLE",
        column_name: "total_amount",
        ordinal_position: 2,
        data_type: "numeric",
        is_nullable: "NO",
      },
    ]);

    expect(metadata.catalog.name).toBe("shop");
    expect(metadata.tables).toHaveLength(1);
    expect(metadata.tables[0].searchText).toContain("orders");
    expect(metadata.columns.map((column) => column.name)).toEqual(["id", "total_amount"]);
  });
});
```

- [x] **Step 2: Define DB adapter contract**

Create `src/adapters/dbAdapter.ts`:

```ts
import { ConnectionProfile, ConnectionTestResult, DatabaseMetadata } from "../domain/types";

export interface DbAdapter {
  id: string;
  displayName: string;
  testConnection(profile: ConnectionProfile, password: string): Promise<ConnectionTestResult>;
  introspect(profile: ConnectionProfile, password: string): Promise<DatabaseMetadata>;
}
```

- [x] **Step 3: Implement PostgreSQL adapter and pure normalizer**

Create `src/adapters/postgresAdapter.ts`:

```ts
import { Client } from "pg";
import { DbAdapter } from "./dbAdapter";
import { ConnectionProfile, ConnectionTestResult, DatabaseMetadata } from "../domain/types";

export interface PostgresMetadataRow {
  table_schema: string;
  table_name: string;
  table_type: string;
  column_name: string;
  ordinal_position: number;
  data_type: string;
  is_nullable: "YES" | "NO";
}

export class PostgresAdapter implements DbAdapter {
  readonly id = "postgres";
  readonly displayName = "PostgreSQL";

  async testConnection(profile: ConnectionProfile, password: string): Promise<ConnectionTestResult> {
    const client = createClient(profile, password);
    try {
      await client.connect();
      await client.query("select 1");
      return { ok: true, message: "Connection successful" };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : "Connection failed" };
    } finally {
      await client.end().catch(() => undefined);
    }
  }

  async introspect(profile: ConnectionProfile, password: string): Promise<DatabaseMetadata> {
    const client = createClient(profile, password);
    try {
      await client.connect();
      const result = await client.query<PostgresMetadataRow>(`
        select
          c.table_schema,
          c.table_name,
          t.table_type,
          c.column_name,
          c.ordinal_position,
          c.data_type,
          c.is_nullable
        from information_schema.columns c
        join information_schema.tables t
          on t.table_schema = c.table_schema
         and t.table_name = c.table_name
        where c.table_schema not in ('pg_catalog', 'information_schema')
        order by c.table_schema, c.table_name, c.ordinal_position
      `);
      return normalizePostgresMetadataRows(profile.database, result.rows);
    } finally {
      await client.end().catch(() => undefined);
    }
  }
}

export function normalizePostgresMetadataRows(catalogName: string, rows: PostgresMetadataRow[]): DatabaseMetadata {
  const catalog = { id: `catalog:${catalogName}`, name: catalogName };
  const schemaMap = new Map<string, DatabaseMetadata["schemas"][number]>();
  const tableMap = new Map<string, DatabaseMetadata["tables"][number]>();
  const columns: DatabaseMetadata["columns"] = [];

  for (const row of rows) {
    const schemaId = `schema:${row.table_schema}`;
    if (!schemaMap.has(schemaId)) {
      schemaMap.set(schemaId, { id: schemaId, catalogId: catalog.id, name: row.table_schema });
    }

    const tableId = `table:${row.table_schema}.${row.table_name}`;
    if (!tableMap.has(tableId)) {
      tableMap.set(tableId, {
        id: tableId,
        schemaId,
        name: row.table_name,
        kind: row.table_type === "VIEW" ? "view" : "table",
        searchText: `${row.table_schema} ${row.table_name}`,
      });
    }

    columns.push({
      id: `column:${row.table_schema}.${row.table_name}.${row.column_name}`,
      tableId,
      name: row.column_name,
      ordinal: row.ordinal_position,
      dataType: row.data_type,
      nullable: row.is_nullable === "YES",
      searchText: `${row.table_schema} ${row.table_name} ${row.column_name} ${row.data_type}`,
    });
  }

  return {
    catalog,
    schemas: [...schemaMap.values()],
    tables: [...tableMap.values()],
    columns,
    primaryKeys: [],
    foreignKeys: [],
    indexes: [],
  };
}

function createClient(profile: ConnectionProfile, password: string): Client {
  return new Client({
    host: profile.host,
    port: profile.port,
    database: profile.database,
    user: profile.username,
    password,
  });
}
```

- [x] **Step 4: Run adapter test**

Run:

```bash
npm test -- test/postgresAdapter.test.ts
```

Expected: adapter normalization test passes without a live PostgreSQL server.

- [ ] **Step 5: Commit**

```bash
git add src/adapters test/postgresAdapter.test.ts
git commit -m "feat: add postgres metadata adapter"
```

### Task 4 Result

Implemented the `DbAdapter` contract, PostgreSQL adapter, and pure PostgreSQL metadata row normalizer with a live-DB-free Vitest test. No commit was created because this workspace has no `.git` repository.

Review fix: aligned PostgreSQL normalizer IDs with the existing public-schema metadata contract (`table:orders`, `column:orders.id`) while keeping non-public schemas collision-safe via schema-qualified IDs. Strengthened adapter tests for exact IDs, schema/table links, nullable mapping, view kind, and multi-schema collisions. Replaced the temporary `pg` shim with real `@types/pg`.

Review fix: added deterministic PostgreSQL metadata ID segment escaping for delimiter-bearing and unsafe schema/table/column names. Existing simple IDs remain unchanged, while dotted public identifiers such as `analytics.orders` now produce escaped IDs and no longer collide with schema-qualified `analytics.orders` tables or columns.

## Task 5: VS Code Command Wiring

**Files:**
- Create: `src/extension.ts`
- Test: `test/extensionCommands.test.ts`

- [x] **Step 1: Write command factory test**

Create `test/extensionCommands.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { createCommandHandlers } from "../src/extension";
import { MockAiProvider } from "../src/ai/mockAiProvider";
import { sampleMetadata } from "../src/fixtures/sampleMetadata";
import { JsonMetadataStore } from "../src/store/jsonMetadataStore";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

describe("createCommandHandlers", () => {
  it("creates callable handlers for MVP commands", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gptdba-extension-"));
    try {
      const store = new JsonMetadataStore(dir);
      await store.saveMetadata({ id: "run:1", startedAt: "2026-05-30T00:00:00.000Z" }, sampleMetadata);
      const handlers = createCommandHandlers(store, new MockAiProvider());

      await expect(handlers.searchTablesAndColumns("order amount")).resolves.toContain("orders");
      await expect(handlers.openErdAroundTable("table:orders")).resolves.toContain("order_items");
      await expect(handlers.generateSqlDraft("order total by customer")).resolves.toContain("select");
      await expect(handlers.analyzeTableImpact("table:orders")).resolves.toContain("customers");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
```

- [x] **Step 2: Implement activation and testable command handlers**

Create `src/extension.ts`:

```ts
import * as vscode from "vscode";
import { AiProvider } from "./ai/aiProvider";
import { MockAiProvider } from "./ai/mockAiProvider";
import { ErdService } from "./services/erdService";
import { ImpactAnalysisService } from "./services/impactAnalysisService";
import { SearchService } from "./services/searchService";
import { TextToSqlService } from "./services/textToSqlService";
import { JsonMetadataStore } from "./store/jsonMetadataStore";
import { MetadataStore } from "./store/metadataStore";

export function activate(context: vscode.ExtensionContext): void {
  const store = new JsonMetadataStore(context.globalStorageUri.fsPath);
  const aiProvider = new MockAiProvider();
  const handlers = createCommandHandlers(store, aiProvider);

  context.subscriptions.push(
    vscode.commands.registerCommand("gptdba.searchTablesAndColumns", async () => {
      const query = await vscode.window.showInputBox({ prompt: "Search tables and columns" });
      if (!query) return;
      vscode.window.showInformationMessage(await handlers.searchTablesAndColumns(query));
    }),
    vscode.commands.registerCommand("gptdba.openErdAroundTable", async () => {
      const tableId = await vscode.window.showInputBox({ prompt: "Table id, for example table:orders" });
      if (!tableId) return;
      vscode.window.showInformationMessage(await handlers.openErdAroundTable(tableId));
    }),
    vscode.commands.registerCommand("gptdba.generateSqlDraft", async () => {
      const question = await vscode.window.showInputBox({ prompt: "Describe the SQL you want" });
      if (!question) return;
      vscode.window.showInformationMessage(await handlers.generateSqlDraft(question));
    }),
    vscode.commands.registerCommand("gptdba.analyzeTableImpact", async () => {
      const tableId = await vscode.window.showInputBox({ prompt: "Table id, for example table:orders" });
      if (!tableId) return;
      vscode.window.showInformationMessage(await handlers.analyzeTableImpact(tableId));
    }),
    vscode.commands.registerCommand("gptdba.indexDatabaseMetadata", async () => {
      vscode.window.showInformationMessage("GPTDBA metadata indexing will be connected to profiles in the next milestone.");
    }),
  );
}

export function deactivate(): void {}

export function createCommandHandlers(store: MetadataStore, aiProvider: AiProvider) {
  const searchService = new SearchService(store);
  const erdService = new ErdService(store);
  const sqlService = new TextToSqlService(searchService, aiProvider);
  const impactService = new ImpactAnalysisService(store);

  return {
    async searchTablesAndColumns(query: string): Promise<string> {
      const results = await searchService.search(query, 5);
      return results.map((result) => `${result.label} (${result.entityType}): ${result.reason}`).join("\n");
    },
    async openErdAroundTable(tableId: string): Promise<string> {
      const graph = await erdService.aroundTable(tableId, 1);
      return graph.nodes.map((node) => node.name).join(", ");
    },
    async generateSqlDraft(question: string): Promise<string> {
      const draft = await sqlService.generateDraft(question);
      return draft.sql;
    },
    async analyzeTableImpact(tableId: string): Promise<string> {
      const candidates = await impactService.analyze(tableId, 1);
      return candidates.map((candidate) => `${candidate.tableName}: ${candidate.reasons.join(", ")}`).join("\n");
    },
  };
}
```

- [x] **Step 3: Run command tests and compile**

Run:

```bash
npm test -- test/extensionCommands.test.ts
npm run compile
```

Expected: command handler tests pass and extension compiles to `dist/extension.js`.

- [ ] **Step 4: Commit**

```bash
git add src/extension.ts test/extensionCommands.test.ts package.json
git commit -m "feat: wire vscode commands"
```

### Task 5 Result

Implemented VS Code command activation wiring and exported testable `createCommandHandlers`. Added node-runnable command handler coverage for search, ERD neighborhood, SQL draft, and impact analysis. Verified with `npm test -- test/extensionCommands.test.ts` and `npm run compile`. Commit intentionally skipped because this workspace has no `.git` repository.

Review fix: command handlers now catch missing first-run `metadata.json` at the handler layer and resolve with a clear prompt to run `GPTDBA: Index Database Metadata` before search, ERD, SQL draft, or impact commands. `JsonMetadataStore` behavior was left unchanged so existing store tests keep validating raw persistence behavior.

## Task 6: Documentation And Verification

**Files:**
- Create: `README.md`
- Modify: `docs/superpowers/specs/2026-05-30-gptdba-design.md`

- [x] **Step 1: Create user-facing README**

Create `README.md`:

```md
# GPTDBA

GPTDBA is a VS Code extension for local database metadata indexing, table and column search, ERD neighborhood exploration, SQL draft generation, and metadata-based table impact analysis.

## MVP Capabilities

- Index normalized database metadata locally.
- Search tables and columns with natural-language terms.
- Explore a table-centered ERD neighborhood.
- Generate SQL drafts from retrieved metadata context.
- Analyze likely table impact from metadata relationships.

## Safety Model

Generated SQL is a draft and is not executed automatically.

The MVP sends metadata only to AI providers. It does not send table rows.

Secrets such as DB passwords and API keys are intended to live in VS Code SecretStorage.

## Development

```bash
npm install
npm test
npm run compile
```

## First Adapter

PostgreSQL is the first real adapter. The domain model and adapter contract are designed so additional databases can be added without changing search, ERD, SQL draft, or impact services.
```

- [x] **Step 2: Update spec status**

Modify the top of `docs/superpowers/specs/2026-05-30-gptdba-design.md`:

```md
Date: 2026-05-30
Status: Implementation plan created
```

- [x] **Step 3: Run full verification**

Run:

```bash
npm test
npm run compile
```

Expected: every test file passes and TypeScript compilation succeeds.

- [x] **Step 4: Commit (skipped per coordinator)**

```bash
git add README.md docs/superpowers/specs/2026-05-30-gptdba-design.md
git commit -m "docs: document gptdba mvp"
```

Skipped: no commit was created because this workspace is not a Git repository and the coordinator explicitly requested no commit.

### Task 6 Result

- Created `README.md` with the actual MVP behavior: local JSON store, mock provider default, PostgreSQL-first adapter, safety model, and development commands.
- Updated the design spec status and MVP scope to reflect the completed implementation more accurately.
- Verification passed: `npm test` ran 5 test files / 12 tests successfully, and `npm run compile` completed successfully.

### Task 7 Result

- Added global database profile management with `Add Database Profile`, `Set Active Database`, and `List Database Profiles` commands.
- Wired `Index Database Metadata` to the active database profile so metadata is indexed on demand instead of being recomputed on every read.
- Added tests for profile storage, active selection, and active-profile indexing behavior.
- Verification passed: `npm test` ran 7 test files / 16 tests successfully, and `npm run compile` completed successfully.

### Task 8 Result

- Added a status bar item that shows the active database profile and the last indexing time.
- Clicking the status bar item opens the active profile indexing flow, so the latest metadata is one click away.
- Added formatter tests for the status bar label and verified the full suite with `npm test` and `npm run compile`.

### Task 9 Result

- Extended the status bar/indexing flow so the displayed timestamp comes from the latest stored ingestion run.
- Added service coverage for indexing timestamps and verified the status bar formatter against the latest-run shape.
- Verified the focused tests and full compile after the change.

### Task 10 Result

- Changed the status bar click action so it now triggers `Index Database Metadata` for the active profile instead of opening the profile list.
- Updated the README and kanban notes to match the new click behavior.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 11 Result

- Added an Explorer sidebar tree view for global database profiles so the active database can be changed from the sidebar instead of only through commands.
- Wired tree items so inactive profiles activate directly and the active profile can jump straight into `Index Database Metadata`.
- Added coverage for the tree view state and empty state, then verified the full suite with `npm test` and `npm run compile`.

### Task 12 Result

- Added Explorer sidebar quick actions for adding a profile, refreshing the tree, and indexing the active database from the view header.
- Registered a refresh command so the tree can be updated without changing active profile state.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 13 Result

- Added a per-profile `lastIndexedAt` timestamp so each database profile remembers when it was last indexed.
- Updated the Explorer sidebar and status bar to read from the profile timestamp, which makes stale databases visible at a glance.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 14 Result

- Added profile-row context menu actions for activating a profile and copying its connection string, while keeping the active profile shortcut to `Index Database Metadata`.
- Added a reusable connection formatter so the sidebar and copy command use the same connection text.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 15 Result

- Added an ERD Webview page that renders the table-centered ERD graph as SVG with a highlighted center table and relationship labels.
- Wired `GPTDBA: Open ERD Around Table` to open the Webview instead of showing the ERD as a plain information message.
- Added Webview renderer tests for SVG output and HTML escaping, then verified the full suite with `npm test` and `npm run compile`.

### Task 16 Result

- Made ERD table nodes clickable in the Webview.
- Added Webview message handling so clicking a table redraws the same panel around that table.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 17 Result

- Added 1-hop and 2-hop controls to the ERD Webview.
- Wired depth changes through Webview messages so the same panel redraws around the current center table with the selected neighborhood depth.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 18 Result

- Added indexed column summaries to ERD table nodes so the graph shows both table relationships and table shape.
- Added `MetadataStore.getColumnsForTables` and implemented it in the JSON store for grouped, ordinal-sorted column lookup.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 19 Result

- Added a profile-scoped semantic overlay model and `JsonSemanticOverlayStore` for table notes and semantic relationships.
- Updated the ERD Webview to render table notes and dashed semantic relationship lines separately from real database foreign keys.
- Added Webview actions for adding a note to the center table and adding semantic relationships without modifying the database schema.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 20 Result

- Added profile-specific index exclusion rules with explicit table IDs and regular expressions matched against `schema.table`.
- Filtered excluded tables and their dependent metadata before writing the local snapshot.
- Added a database profile context-menu flow for selecting excluded tables and editing regex rules.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 21 Result

- Replaced the `Add Database Profile` input-box chain with a modal Webview form so profile creation now feels like a GUI workflow.
- Kept the existing profile storage and activation flow intact by parsing the submitted form into the same `DatabaseProfileInput` shape.
- Added a focused Webview renderer test for the form fields and submission parsing, then verified the full suite with `npm test` and `npm run compile`.

### Task 22 Result

- Split the database profile form into a reusable core module for defaults and submission parsing, leaving the Webview file as a presentation-only renderer.
- Kept the VS Code command wiring on top of the new core parser so the same logic can be reused by future web or JetBrains frontends.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 23 Result

- Split ERD presentation data creation into a reusable core model so layout, counts, nodes, edges, and semantic overlays can be shared outside VS Code Webviews.
- Kept the Webview layer focused on rendering only, while the core model now owns the platform-neutral ERD presentation shape.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 24 Result

- Split the database profiles sidebar into a reusable core presentation model that computes labels, descriptions, tooltips, and connection text without depending on VS Code tree items.
- Kept the VS Code tree provider focused on adapting the core model into sidebar nodes and commands, which makes the profile list easier to reuse in other frontends.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 25 Result

- Split the index exclusions flow into a reusable core presentation model that computes table options and the editable pattern text without depending on VS Code prompts.
- Kept the VS Code command focused on adapting the core model into `QuickPick` and `InputBox` prompts, which makes the exclusions editor easier to reuse in other frontends.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 26 Result

- Split the database status bar text and tooltip into a reusable core presentation model so the same status logic can be reused outside VS Code.
- Kept the VS Code status bar wiring focused on reading the core status model and applying it to the status item.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 27 Result

- Split the database profile form text, labels, placeholders, and action labels into a reusable core presentation model so the same form can be rendered outside VS Code.
- Kept the Webview renderer focused on converting the core form model into HTML, while the existing submission parser stays in the logic layer.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 28 Result

- Split search, SQL draft, and impact output formatting into reusable core presentation models so the same result rendering rules can be reused outside VS Code commands.
- Kept the command handlers focused on service calls and presentation-model composition instead of string formatting.
- Verified the full suite with `npm test` and `npm run compile`.

### Task 29 Result

- Split the active database profile selector and semantic relation prompts into reusable core presentation models so the same input flows can be rendered outside VS Code prompts.
- Kept the VS Code prompt logic focused on adapting those models into `QuickPick` and `InputBox` interactions.
- Verified the full suite with `npm test` and `npm run compile`.

## Self-Review

Spec coverage:

- Local metadata indexing foundation is covered by Tasks 1 and 2.
- Adapter abstraction and first PostgreSQL adapter are covered by Task 4.
- AI provider abstraction and deterministic provider are covered by Task 3.
- Search, ERD, SQL draft, and impact workflows are covered by Tasks 3 and 5.
- VS Code command surface is covered by Task 5.
- Documentation and verification are covered by Task 6.
- Active database metadata indexing is covered by Task 7.
- Active database status bar feedback is covered by Task 8.
- Active database status bar click-to-index behavior is covered by Task 10.
- Explorer sidebar database profile browsing is covered by Task 11.
- Explorer sidebar quick actions are covered by Task 12.
- Per-profile last indexed timestamps are covered by Task 13.
- Database profile context menu actions are covered by Task 14.
- ERD Webview rendering is covered by Task 15.
- ERD node click navigation is covered by Task 16.
- ERD depth selection is covered by Task 17.
- ERD node column summaries are covered by Task 18.
- ERD semantic overlay notes and relations are covered by Task 19.
- Per-profile index exclusions are covered by Task 20.
- Add Database Profile Webview form is covered by Task 21.
- View/logic split for the database profile form is covered by Task 22.
- ERD presentation model split is covered by Task 23.
- Database profiles list presentation model split is covered by Task 24.
- Index exclusions presentation model split is covered by Task 25.
- Database status bar presentation model split is covered by Task 26.
- Database profile form presentation model split is covered by Task 27.
- Search and draft result presentation model split is covered by Task 28.
- Command input presentation model split is covered by Task 29.

Known implementation choices:

- The first store is JSON rather than SQLite or DuckDB so the MVP can be implemented and tested without native extension packaging risk. The `MetadataStore` interface preserves the path to SQLite, DuckDB, Neo4j, Qdrant, or pgvector.
- The first vector behavior is deterministic and test-friendly rather than a production ANN index. It validates the service boundaries before introducing heavier dependencies.
- Most command surfaces still use input boxes and information messages, but `Add Database Profile` now uses a modal Webview form. Other richer panels can be added after the service layer is stable.
- The database profile form now has a small core module for defaults and parsing, so non-VS Code frontends can reuse the same logic.
- The ERD Webview now consumes a reusable core presentation model, which makes a React, web, or JetBrains renderer much easier to add later.
- The database profiles tree now consumes a reusable core presentation model, which makes a React, web, or JetBrains profile list much easier to add later.
- The index exclusions flow now consumes a reusable core presentation model, which makes a React, web, or JetBrains exclusions editor much easier to add later.
- The database status bar now consumes a reusable core presentation model, which makes a React, web, or JetBrains status indicator much easier to add later.
- The database profile form now consumes a reusable core presentation model, which makes a React, web, or JetBrains profile form much easier to add later.
- Search results, SQL drafts, and impact summaries now consume reusable core presentation models, which makes a React, web, or JetBrains command UI much easier to add later.
- Database profile selection and semantic relation inputs now consume reusable core presentation models, which makes a React, web, or JetBrains prompt UI much easier to add later.
