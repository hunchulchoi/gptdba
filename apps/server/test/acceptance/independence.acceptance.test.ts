import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AdapterRegistry,
  ConnectionSpec,
  Credentials,
  DatabaseAdapter,
  DatabaseMetadata,
  ScopedSearchQuery,
  SearchBackend,
  SearchDocument,
  SearchDocumentRef,
  SearchHit,
  SearchPage,
} from "@gptdba/core";
import type { SearchIndexStore } from "../../src/jobs/searchIndexer";
import { Stack, createUser, login, makeStack, request } from "../support/authStack";
import { until } from "../support/fakeAdapter";

/**
 * GPTWEB-22: core and the UI do not depend on a concrete driver or search engine. Proof 1 (behavioural): a brand-new
 * adapter id and a brand-new SearchBackend, registered through the registry / DI only, serve collect + search +
 * detail + DDL through the HTTP API, with no pg / mariadb / oracledb involved on the source side. Proof 2 (static):
 * the layers that must not know a driver do not import one.
 */

const enc = encodeURIComponent;

/** A database nobody has heard of: one schema, a table with a comment, a view. */
class AcmeAdapter implements DatabaseAdapter {
  readonly id = "acmedb";
  readonly displayName = "Acme DB";
  readonly connectionForm = { defaultPort: 7777, databaseLabel: "namespace" };
  readonly capabilities = { objectKinds: ["table" as const, "view" as const], sourceKinds: ["table" as const], dataPreview: false, foreignKeys: true, indexes: false, dependencies: { catalog: [] as never[], parsed: [] as never[] } };
  readonly calls: string[] = [];

  async testConnection() {
    this.calls.push("test");
    return { ok: true, message: "ok" };
  }
  async getServerInfo() {
    return { adapterId: this.id, version: "0.9-acme" };
  }
  async collect(spec: ConnectionSpec, _credentials: Credentials): Promise<DatabaseMetadata> {
    this.calls.push("collect");
    return {
      catalog: { id: `catalog:${spec.database}`, name: spec.database },
      server: { adapterId: this.id, displayName: this.displayName, version: "0.9-acme" },
      schemas: [{ id: "schema:main", catalogId: `catalog:${spec.database}`, name: "main" }],
      objects: [
        { id: "table:main.Widgets", schemaId: "schema:main", name: "Widgets", kind: "table", searchText: "main Widgets", comment: "Things we sell" },
        { id: "table:main.widget_parts", schemaId: "schema:main", name: "widget_parts", kind: "table", searchText: "main widget_parts" },
        { id: "view:main.sellable", schemaId: "schema:main", name: "sellable", kind: "view", searchText: "main sellable" },
      ],
      columns: [
        { id: "column:main.Widgets.id", tableId: "table:main.Widgets", name: "id", ordinal: 1, dataType: "int", nullable: false, searchText: "id" },
        { id: "column:main.widget_parts.widget_id", tableId: "table:main.widget_parts", name: "widget_id", ordinal: 1, dataType: "int", nullable: false, searchText: "widget_id" },
      ],
      primaryKeys: [],
      foreignKeys: [
        { id: "fk:main.widget_parts.fk", name: "fk", sourceTableId: "table:main.widget_parts", sourceColumnIds: ["column:main.widget_parts.widget_id"], targetTableId: "table:main.Widgets", targetColumnIds: ["column:main.Widgets.id"] },
      ],
      indexes: [],
    };
  }
  async getObjectSource(_spec: ConnectionSpec, _credentials: Credentials, request: { objectName: string }): Promise<string> {
    this.calls.push("source");
    return `-- acme ddl\nCREATE ENTITY ${request.objectName}`;
  }
}

/** A search engine that is not PostgreSQL and not the core reference one: a flat list, every answer tagged "acme-index". */
class AcmeSearchEngine implements SearchBackend, SearchIndexStore {
  readonly id = "acme-index";
  readonly capabilities = { modes: ["exact" as const, "partial" as const] };
  readonly docs = new Map<string, SearchDocument>();
  readonly indexed = new Map<string, string>();
  searches = 0;

  async index(docs: SearchDocument[]): Promise<void> {
    docs.forEach((doc) => this.docs.set(`${doc.connectionId}|${doc.objectId}`, doc));
  }
  async remove(refs: SearchDocumentRef[]): Promise<void> {
    refs.forEach((ref) => this.docs.delete(`${ref.connectionId}|${ref.objectId}`));
  }
  async search(query: ScopedSearchQuery): Promise<SearchPage> {
    this.searches += 1;
    const text = query.text.toLowerCase();
    const hits: SearchHit[] = [];
    for (const doc of this.docs.values()) {
      if (!query.scope.connectionIds.includes(doc.connectionId)) continue;
      if (query.scope.kinds && !query.scope.kinds.includes(doc.objectKind)) continue;
      const name = doc.name.toLowerCase();
      const mode = name === text ? "exact" : name.includes(text) ? "partial" : undefined;
      if (mode === undefined || !query.modes.includes(mode)) continue;
      hits.push({ connectionId: doc.connectionId, collectionId: doc.collectionId, objectId: doc.objectId, objectKind: doc.objectKind, score: mode === "exact" ? 100 : 10, reasons: [{ mode, detail: "acme-index" }] });
    }
    hits.sort((a, b) => b.score - a.score || a.objectId.localeCompare(b.objectId));
    return { hits: hits.slice(0, query.limit) };
  }
  async indexedCollectionId(connectionId: string): Promise<string | null> {
    return this.indexed.get(connectionId) ?? null;
  }
  async replaceConnection(connectionId: string, collectionId: string, batches: AsyncIterable<SearchDocument[]>): Promise<void> {
    for (const key of [...this.docs.keys()].filter((k) => k.startsWith(`${connectionId}|`))) this.docs.delete(key);
    for await (const batch of batches) await this.index(batch);
    this.indexed.set(connectionId, collectionId);
  }
}

describe("a new adapter and a new search engine plug in through the registry and DI only", () => {
  const acme = new AcmeAdapter();
  const engine = new AcmeSearchEngine();
  let s: Stack;
  let cookie: string;
  let cid: string;

  beforeAll(async () => {
    // The only adapter of this server is the new one: the Oracle / PostgreSQL / MariaDB adapters (and their drivers) are not involved.
    const registry = new AdapterRegistry().register(acme);
    s = await makeStack("memory", { adapters: registry, search: { store: engine, backend: engine } });
    cookie = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
    const created = await request(s, "POST", "/connections", { cookie, body: { name: "acme", adapterId: "acmedb", host: "h", port: 7777, databaseName: "ns", username: "u", password: "Sup3r-Unique-Db-Password!" } });
    expect(created.status).toBe(201);
    cid = created.body.id;
  });
  afterAll(async () => {
    await s?.cleanup();
  });

  it("is listed with its own capabilities and form hints", async () => {
    const res = await request(s, "GET", "/adapters", { cookie });
    expect(res.body.adapters).toEqual([
      {
        id: "acmedb",
        displayName: "Acme DB",
        defaultPort: 7777,
        databaseLabel: "namespace",
        capabilities: { objectKinds: ["table", "view"], sourceKinds: ["table"], dataPreview: false, foreignKeys: true, indexes: false, dependencies: { catalog: [], parsed: [] } },
      },
    ]);
  });

  it("tests, collects, searches (through the injected engine), shows detail and DDL, and treats unsupported things as capabilities", async () => {
    expect((await request(s, "POST", `/connections/${cid}/test`, { cookie })).body).toMatchObject({ ok: true, serverVersion: "0.9-acme" });
    const started = await request(s, "POST", `/connections/${cid}/collections`, { cookie });
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${started.body.collectionId}`, { cookie })).body.status), 10_000);
    await s.runner.idle();
    expect((await request(s, "GET", `/connections/${cid}/collections/${started.body.collectionId}`, { cookie })).body).toMatchObject({ status: "succeeded", counts: { objects: 3, foreignKeys: 1 } });

    // the injected engine answered, nothing else could have
    const exact = await request(s, "GET", `/connections/${cid}/search?q=Widgets`, { cookie });
    expect(exact.body.hits[0].object.name).toBe("Widgets");
    expect(exact.body.hits[0].reasons).toEqual([{ mode: "exact", detail: "acme-index" }]);
    expect(exact.body.hits.map((h: { object: { name: string } }) => h.object.name)).toEqual(["Widgets", "widget_parts"].slice(0, exact.body.hits.length));
    expect(engine.searches).toBeGreaterThan(0);
    // it only supports exact and partial: semantic is reported off, not failed and not an error
    expect(exact.body.semantic).toBe("off");
    expect((await request(s, "GET", `/connections/${cid}/search?q=sell&kind=view`, { cookie })).body.hits.map((h: { object: { name: string } }) => h.object.name)).toEqual(["sellable"]);

    const detail = await request(s, "GET", `/connections/${cid}/objects/${enc("table:main.Widgets")}`, { cookie });
    expect(detail.body.object).toMatchObject({ name: "Widgets", comment: "Things we sell" });
    expect((await request(s, "GET", `/connections/${cid}/objects/${enc("table:main.Widgets")}/ddl`, { cookie })).body.ddl).toContain("CREATE ENTITY Widgets");

    // DDL of a view is not in this adapter's sourceKinds, preview is off: 422 capability, not 200-empty / 500
    for (const [path, id] of [["ddl", "view:main.sellable"], ["preview", "table:main.Widgets"]] as const) {
      const res = await request(s, "GET", `/connections/${cid}/objects/${enc(id)}/${path}`, { cookie });
      expect(res.status, path).toBe(422);
      expect(res.body.code).toBe("UNSUPPORTED_CAPABILITY");
    }
    const graph = await request(s, "POST", `/connections/${cid}/graph`, { cookie, body: { objectIds: ["table:main.widget_parts"], expandDepth: 1 } });
    expect(graph.body.edges).toHaveLength(1);
    expect(acme.calls).toEqual(expect.arrayContaining(["test", "collect", "source"]));
  });
});

// ── static boundaries ─────────────────────────────────────────────────────────────────────────────────────────────
const root = join(__dirname, "..", "..", "..", "..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === "node_modules" || entry === "dist" ? [] : sources(path);
    return /\.(ts|tsx)$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [path] : [];
  });
}

function importers(dir: string, pattern: RegExp): string[] {
  return sources(join(root, dir))
    .filter((file) => pattern.test(readFileSync(file, "utf8")))
    .map((file) => relative(root, file));
}

const DRIVERS = /from\s+["'](pg|pg-[\w-]+|mariadb|mysql2?|oracledb|better-sqlite3|vscode)["']|require\(["'](pg|mariadb|mysql2?|oracledb)["']\)/;
const SERVER_FRAMEWORK = /from\s+["'](fastify|@fastify\/[\w-]+|node:fs|fs)["']/;

describe("layer boundaries (static)", () => {
  it("packages/core knows no driver, web framework, vscode or file system", () => {
    expect(importers("packages/core/src", DRIVERS)).toEqual([]);
    expect(importers("packages/core/src", SERVER_FRAMEWORK)).toEqual([]);
    expect(importers("packages/core/src", /@gptdba\/adapters/)).toEqual([]);
  });

  it("the web UI knows no driver and no adapter package", () => {
    expect(importers("apps/web/src", DRIVERS)).toEqual([]);
    expect(importers("apps/web/src", /@gptdba\/adapters/)).toEqual([]);
    expect(importers("apps/web/src", /from\s+["']fastify/)).toEqual([]);
  });

  it("services, routes, jobs and the embedding worker see repositories and ports, not drivers; adapters are wired only at startup/import", () => {
    for (const dir of ["apps/server/src/services", "apps/server/src/http", "apps/server/src/jobs", "apps/server/src/embedding"]) {
      expect(importers(dir, DRIVERS), dir).toEqual([]);
      expect(importers(dir, /@gptdba\/adapters/), dir).toEqual([]);
    }
    expect(importers("apps/server/src", /@gptdba\/adapters/).sort()).toEqual(["apps/server/src/import/legacyImporter.ts", "apps/server/src/main.ts"]);
  });

  it("the adapters package does not depend on the server, the web or each other's drivers", () => {
    expect(importers("packages/adapters/src", /@gptdba\/(server|web)|fastify/)).toEqual([]);
    const pgOnly = readFileSync(join(root, "packages/adapters/src/postgresAdapter.ts"), "utf8");
    expect(pgOnly).not.toMatch(/from\s+["'](mariadb|oracledb)["']/);
    const mariaOnly = readFileSync(join(root, "packages/adapters/src/mariadbAdapter.ts"), "utf8");
    expect(mariaOnly).not.toMatch(/from\s+["'](pg|oracledb)["']/);
  });
});
