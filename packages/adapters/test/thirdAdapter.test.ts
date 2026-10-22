import { describe, expect, it } from "vitest";
import {
  ConnectionFailedError,
  ConnectionSpec,
  Credentials,
  DatabaseAdapter,
  DatabaseMetadata,
  OperationContext,
  withOperationContext,
} from "@gptdba/core";
import { AdapterScenario, describeDatabaseAdapterContract } from "@gptdba/core/testing";
import { createDefaultAdapterRegistry } from "../src";

/**
 * Done criterion: a new database is "registration + adapter implementation". This adapter lives in a test file and
 * imports only the public @gptdba/core API; nothing in core, the registry factory or any UI is edited for it.
 */
class FakeThirdAdapter implements DatabaseAdapter {
  readonly id = "fakedb";
  readonly displayName = "FakeDB";
  readonly capabilities = {
    objectKinds: ["table" as const, "view" as const],
    sourceKinds: [] as never[],
    dataPreview: false,
    foreignKeys: false,
    indexes: false,
  };

  constructor(private readonly scenario: AdapterScenario) {}

  private run<T>(credentials: Credentials, ctx: OperationContext | undefined, work: () => T): Promise<T> {
    return withOperationContext(ctx, async () => {
      if (this.scenario === "hang") {
        return new Promise<T>(() => undefined);
      }
      if (this.scenario === "unreachable") {
        throw new ConnectionFailedError(this.id, new Error(`refused for password ${credentials.password}`), [credentials.password]);
      }
      return work();
    });
  }

  async testConnection(_spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext) {
    try {
      await this.run(credentials, ctx, () => undefined);
      return { ok: true, message: "ok" };
    } catch (error) {
      if (error instanceof ConnectionFailedError) {
        return { ok: false, message: error.message };
      }
      throw error;
    }
  }

  getServerInfo(_spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext) {
    return this.run(credentials, ctx, () => ({ adapterId: this.id, version: "1.0" }));
  }

  collect(spec: ConnectionSpec, credentials: Credentials, ctx?: OperationContext): Promise<DatabaseMetadata> {
    return this.run(credentials, ctx, () => ({
      catalog: { id: `catalog:${spec.database}`, name: spec.database },
      server: { adapterId: this.id, displayName: this.displayName, version: "1.0" },
      schemas: [{ id: "schema:main", catalogId: `catalog:${spec.database}`, name: "main" }],
      objects: [
        { id: "table:main.items", schemaId: "schema:main", name: "items", kind: "table", searchText: "items" },
        { id: "view:main.item_names", schemaId: "schema:main", name: "item_names", kind: "view", searchText: "item names" },
      ],
      columns: [{ id: "column:main.items.id", tableId: "table:main.items", name: "id", ordinal: 1, dataType: "int", nullable: false, searchText: "id" }],
      primaryKeys: [],
      foreignKeys: [],
      indexes: [],
    }));
  }
}

describe("a third database adapter", () => {
  it("registers next to Oracle, PostgreSQL and MariaDB without touching core", () => {
    const registry = createDefaultAdapterRegistry();
    registry.register(new FakeThirdAdapter("ok"));

    expect(registry.list().map((adapter) => adapter.id)).toEqual(["oracle", "postgres", "mariadb", "fakedb"]);
    expect(registry.require("fakedb").displayName).toBe("FakeDB");
    expect(() => registry.register(new FakeThirdAdapter("ok"))).toThrowError(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });
});

describeDatabaseAdapterContract("FakeDB (third adapter)", (scenario) => new FakeThirdAdapter(scenario), {
  spec: { host: "x", port: 1, database: "fake" },
  credentials: { username: "u", password: "fake-s3cr3t" },
  scenarios: { unreachable: true, hang: true },
  expectedObjectIds: ["table:main.items", "view:main.item_names"],
});
