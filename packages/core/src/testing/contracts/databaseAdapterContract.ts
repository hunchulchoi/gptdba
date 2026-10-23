import { DatabaseMetadata, SchemaObjectKind } from "../../domain/types";
import { isRelationalObject } from "../../domain/schemaObjects";
import { dependencyId } from "../../domain/dependencies";
import {
  ConnectionSpec,
  Credentials,
  DatabaseAdapter,
  DbObjectSourceRequest,
  TableDataPreviewRequest,
} from "../../ports/databaseAdapter";

/**
 * - ok: reachable and healthy
 * - unreachable: connecting fails; the driver error echoes the password so tests can prove it is masked
 * - hang: connecting never completes (for timeout / cancellation)
 * - queryFails: connecting works, every statement fails; the driver error echoes the password
 * - hangQuery: connecting works, statements never settle (an active query that must be interrupted)
 * - lateConnect: connecting completes only after ~40ms, i.e. after the tests below cancelled the operation
 * - permissionDenied: connecting works, every statement fails with the driver's "insufficient privilege" error; the
 *   driver message echoes the account name and a client IP (GPTWEB-36), which must never reach the typed error
 */
export type AdapterScenario = "ok" | "unreachable" | "hang" | "queryFails" | "hangQuery" | "lateConnect" | "permissionDenied";

/** Lets the contract see what the mocked driver did, so cancellation can be checked for cleanup, not just rejection. */
export interface AdapterResourceProbe {
  /** Forget everything seen so far (called before each scenario). */
  reset(): void;
  /** Connections/clients that finished connecting and were not closed or destroyed afterwards. */
  openConnections(): number;
  /** Statements any connection was asked to execute. */
  statementsExecuted(): number;
}

export interface DatabaseAdapterContractFixtures {
  spec: ConnectionSpec;
  /** Use a distinctive password: it is asserted to be absent from every error and result. */
  credentials: Credentials;
  /** Scenarios the factory can produce besides "ok". */
  scenarios: { unreachable: boolean; hang: boolean; queryFails?: boolean; hangQuery?: boolean; lateConnect?: boolean; permissionDenied?: boolean };
  /** Required for the hangQuery and lateConnect scenarios. */
  probe?: AdapterResourceProbe;
  /** Object ids `collect` must include when the scenario is "ok". */
  expectedObjectIds?: string[];
  /** A supported source request whose result must be non-empty (skipped when sourceKinds is empty). */
  sourceRequest?: DbObjectSourceRequest;
  previewRequest?: TableDataPreviewRequest;
}

const ALL_KINDS: SchemaObjectKind[] = ["table", "view", "procedure", "function", "package", "trigger", "sequence"];

/**
 * Behavior every DatabaseAdapter must share. Registering a new database = implementing the port and passing this
 * suite; nothing in core or the UI changes.
 */
export function describeDatabaseAdapterContract(
  name: string,
  makeAdapter: (scenario: AdapterScenario) => DatabaseAdapter,
  fixtures: DatabaseAdapterContractFixtures,
  skip = false,
): void {
  const { spec, credentials } = fixtures;
  const expectNoIdentifyingText = (text: string, label: string) => {
    expect(text, label).not.toContain(credentials.username);
    expect(text, label).not.toContain(spec.host);
    expect(text, label).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
  };

  describe.skipIf(skip)(`${name} database adapter contract`, () => {
    it("identifies itself and declares consistent capabilities", () => {
      const adapter = makeAdapter("ok");
      const { capabilities } = adapter;

      expect(adapter.id).toMatch(/^[a-z][a-z0-9_-]*$/);
      expect(adapter.displayName).toBeTruthy();
      expect(adapter.connectionForm.defaultPort).toBeGreaterThan(0);
      expect(adapter.connectionForm.databaseLabel).toBeTruthy();
      expect(capabilities.objectKinds).toEqual(expect.arrayContaining(["table"]));
      for (const kind of capabilities.sourceKinds) {
        expect(capabilities.objectKinds).toContain(kind);
      }
      expect(typeof adapter.getObjectSource === "function").toBe(capabilities.sourceKinds.length > 0);
      expect(typeof adapter.previewData === "function").toBe(capabilities.dataPreview);
    });

    it("tests the connection", async () => {
      const result = await makeAdapter("ok").testConnection(spec, credentials);

      expect(result.ok).toBe(true);
      expect(JSON.stringify(result)).not.toContain(credentials.password);
    });

    it("reports server info for its own adapter id", async () => {
      const adapter = makeAdapter("ok");
      const info = await adapter.getServerInfo(spec, credentials);

      expect(info.adapterId).toBe(adapter.id);
      expect(info.version === undefined || info.version.length > 0).toBe(true);
    });

    it("collects metadata that only uses declared kinds and is referentially consistent", async () => {
      const adapter = makeAdapter("ok");
      const metadata = await adapter.collect(spec, credentials);

      assertCollectedMetadata(adapter, metadata);
      expect(metadata.server?.adapterId).toBe(adapter.id);
      for (const id of fixtures.expectedObjectIds ?? []) {
        expect(metadata.objects.map((object) => object.id)).toContain(id);
      }
      expect(JSON.stringify(metadata)).not.toContain(credentials.password);
    });

    it("produces object source for supported kinds and rejects unsupported ones explicitly", async () => {
      const adapter = makeAdapter("ok");
      if (fixtures.sourceRequest && adapter.getObjectSource) {
        const source = await adapter.getObjectSource(spec, credentials, fixtures.sourceRequest);
        expect(source.trim().length).toBeGreaterThan(0);
      }

      if (adapter.getObjectSource) {
        for (const kind of ALL_KINDS.filter((candidate) => !adapter.capabilities.sourceKinds.includes(candidate))) {
          await expect(
            adapter.getObjectSource(spec, credentials, { schemaName: "s", objectName: "o", objectKind: kind }),
          ).rejects.toMatchObject({ code: "UNSUPPORTED_CAPABILITY" });
        }
      }
    });

    it("previews data within the requested limit, or declares it unsupported", async () => {
      const adapter = makeAdapter("ok");
      if (!adapter.capabilities.dataPreview || !adapter.previewData) {
        expect(adapter.previewData).toBeUndefined();
        return;
      }
      if (fixtures.previewRequest) {
        const preview = await adapter.previewData(spec, credentials, fixtures.previewRequest);
        expect(preview.rows.length).toBeLessThanOrEqual(fixtures.previewRequest.limit);
        expect(preview.columns.length).toBeGreaterThan(0);
        expect(preview.rows.every((row) => row.length === preview.columns.length)).toBe(true);
      }
    });

    it.runIf(fixtures.scenarios.unreachable)("fails with ConnectionFailedError and never echoes the password", async () => {
      const adapter = makeAdapter("unreachable");

      for (const call of [
        () => adapter.collect(spec, credentials),
        () => adapter.getServerInfo(spec, credentials),
      ]) {
        const error = await call().then(
          () => undefined,
          (caught: unknown) => caught as Error & { code?: string },
        );
        expect(error?.code).toBe("CONNECTION_FAILED");
        expect(error?.message).not.toContain(credentials.password);
        expectNoIdentifyingText(error!.message, "connection error message");
      }

      const probe = await adapter.testConnection(spec, credentials);
      expect(probe.ok).toBe(false);
      expect(probe.message).not.toContain(credentials.password);
      expectNoIdentifyingText(JSON.stringify(probe), "testConnection result");
    });

    it.runIf(fixtures.scenarios.hang)("honors timeoutMs with OperationTimeoutError", async () => {
      const adapter = makeAdapter("hang");

      await expect(adapter.collect(spec, credentials, { timeoutMs: 25 })).rejects.toMatchObject({ code: "OPERATION_TIMEOUT" });
      await expect(adapter.testConnection(spec, credentials, { timeoutMs: 25 })).rejects.toMatchObject({ code: "OPERATION_TIMEOUT" });
    });

    it.runIf(fixtures.scenarios.hang)("honors cancellation, before and during the operation", async () => {
      const adapter = makeAdapter("hang");
      const already = new AbortController();
      already.abort();
      await expect(adapter.collect(spec, credentials, { signal: already.signal })).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });

      const later = new AbortController();
      const pending = adapter.collect(spec, credentials, { signal: later.signal });
      setTimeout(() => later.abort(), 10);
      await expect(pending).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    });

    it.runIf(fixtures.scenarios.queryFails)("wraps statement failures in a typed QUERY_FAILED error without secrets", async () => {
      const adapter = makeAdapter("queryFails");
      const calls: (() => Promise<unknown>)[] = [
        () => adapter.collect(spec, credentials),
        ...(adapter.previewData && fixtures.previewRequest ? [() => adapter.previewData!(spec, credentials, fixtures.previewRequest!)] : []),
        ...(adapter.getObjectSource && fixtures.sourceRequest ? [() => adapter.getObjectSource!(spec, credentials, fixtures.sourceRequest!)] : []),
      ];

      for (const call of calls) {
        const error = await call().then(
          () => undefined,
          (caught: unknown) => caught as Error & { code?: string },
        );
        expect(error?.code).toBe("QUERY_FAILED");
        expect(error?.message).not.toContain(credentials.password);
        expect(JSON.stringify(error)).not.toContain(credentials.password);
      }
      const probe = await adapter.testConnection(spec, credentials);
      expect(probe.ok).toBe(false);
      expect(probe.message).not.toContain(credentials.password);
    });

    it.runIf(fixtures.scenarios.permissionDenied)("maps insufficient-privilege failures to PERMISSION_DENIED without leaking driver text, account or host", async () => {
      const adapter = makeAdapter("permissionDenied");
      const calls: [string, () => Promise<unknown>, { schemaName: string; objectName: string; objectKind: string } | undefined][] = [];
      if (adapter.getObjectSource && fixtures.sourceRequest) {
        calls.push(["source", () => adapter.getObjectSource!(spec, credentials, fixtures.sourceRequest!), fixtures.sourceRequest]);
      }
      if (adapter.previewData && fixtures.previewRequest) {
        const { schemaName, tableName } = fixtures.previewRequest;
        calls.push(["preview", () => adapter.previewData!(spec, credentials, fixtures.previewRequest!), { schemaName, objectName: tableName, objectKind: "table" }]);
      }
      expect(calls.length).toBeGreaterThan(0);

      for (const [operation, call, ref] of calls) {
        const error = await call().then(
          () => undefined,
          (caught: unknown) => caught as Error & { code?: string; operation?: string; objectRef?: unknown; causeCode?: string },
        );
        expect(error?.code, operation).toBe("PERMISSION_DENIED");
        expect(error?.operation).toBe(operation);
        expect(error?.objectRef).toMatchObject(ref ?? {});
        expect(error?.causeCode).toBeTruthy();
        for (const text of [error!.message, JSON.stringify(error)]) {
          expect(text).not.toContain(credentials.password);
          expect(text).not.toContain(credentials.username);
          expect(text).not.toContain(spec.host);
          expect(text).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
          expect(text.toLowerCase()).not.toContain("denied to user");
          expect(text.toLowerCase()).not.toContain("insufficient privileges");
        }
      }
    });

    it.runIf(fixtures.scenarios.hangQuery)("closes the connection when an active query is cancelled or times out", async () => {
      const probe = requireProbe(fixtures);
      const adapter = makeAdapter("hangQuery");

      probe.reset();
      const controller = new AbortController();
      const pending = adapter.collect(spec, credentials, { signal: controller.signal });
      await waitFor(() => probe.statementsExecuted() > 0);
      expect(probe.openConnections()).toBe(1);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
      await waitFor(() => probe.openConnections() === 0);
      expect(probe.openConnections()).toBe(0);

      probe.reset();
      await expect(adapter.collect(spec, credentials, { timeoutMs: 30 })).rejects.toMatchObject({ code: "OPERATION_TIMEOUT" });
      await waitFor(() => probe.openConnections() === 0);
      expect(probe.openConnections()).toBe(0);
    });

    it.runIf(fixtures.scenarios.lateConnect)("closes a connection that completes after cancellation and runs no SQL on it", async () => {
      const probe = requireProbe(fixtures);
      const adapter = makeAdapter("lateConnect");

      probe.reset();
      const controller = new AbortController();
      const pending = adapter.collect(spec, credentials, { signal: controller.signal });
      setTimeout(() => controller.abort(), 5);
      await expect(pending).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(probe.statementsExecuted()).toBe(0);
      expect(probe.openConnections()).toBe(0);

      probe.reset();
      await expect(adapter.collect(spec, credentials, { timeoutMs: 5 })).rejects.toMatchObject({ code: "OPERATION_TIMEOUT" });
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(probe.statementsExecuted()).toBe(0);
      expect(probe.openConnections()).toBe(0);
    });

    it("rejects an already-aborted signal even when reachable", async () => {
      const controller = new AbortController();
      controller.abort();

      await expect(makeAdapter("ok").collect(spec, credentials, { signal: controller.signal })).rejects.toMatchObject({
        code: "OPERATION_CANCELLED",
      });
    });
  });
}

function requireProbe(fixtures: DatabaseAdapterContractFixtures): AdapterResourceProbe {
  if (!fixtures.probe) {
    throw new Error("fixtures.probe is required for the hangQuery and lateConnect scenarios");
  }
  return fixtures.probe;
}

async function waitFor(condition: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Structural invariants every collected DatabaseMetadata must satisfy, whatever the database. */
export function assertCollectedMetadata(adapter: DatabaseAdapter, metadata: DatabaseMetadata): void {
  const { capabilities } = adapter;
  const schemaIds = new Set(metadata.schemas.map((schema) => schema.id));
  const objectIds = new Set(metadata.objects.map((object) => object.id));
  const relationalIds = new Set(metadata.objects.filter(isRelationalObject).map((object) => object.id));
  const columnIds = new Set(metadata.columns.map((column) => column.id));
  const tableOfColumn = new Map(metadata.columns.map((column) => [column.id, column.tableId]));
  const belongsTo = (columnId: string, tableId: string) => tableOfColumn.get(columnId) === tableId;

  // Ids become `*_key` primary keys in the app store (GPTWEB-17 section 7): a collision would fail the whole collection.
  expect(schemaIds.size, "schema ids are unique").toBe(metadata.schemas.length);
  expect(objectIds.size, "object ids are unique").toBe(metadata.objects.length);
  expect(columnIds.size, "column ids are unique").toBe(metadata.columns.length);
  expect(new Set(metadata.primaryKeys.map((key) => key.id)).size, "primary key ids are unique").toBe(metadata.primaryKeys.length);
  expect(new Set(metadata.foreignKeys.map((fk) => fk.id)).size, "foreign key ids are unique").toBe(metadata.foreignKeys.length);
  expect(new Set(metadata.indexes.map((index) => index.id)).size, "index ids are unique").toBe(metadata.indexes.length);
  for (const schema of metadata.schemas) {
    expect(schema.catalogId).toBe(metadata.catalog.id);
  }
  for (const object of metadata.objects) {
    expect(capabilities.objectKinds).toContain(object.kind);
    expect(schemaIds.has(object.schemaId)).toBe(true);
  }
  for (const column of metadata.columns) {
    expect(relationalIds.has(column.tableId)).toBe(true);
  }
  for (const key of metadata.primaryKeys) {
    expect(relationalIds.has(key.tableId)).toBe(true);
    key.columnIds.forEach((id) => expect(belongsTo(id, key.tableId)).toBe(true));
  }
  for (const index of metadata.indexes) {
    expect(relationalIds.has(index.tableId)).toBe(true);
    index.columnIds.forEach((id) => expect(belongsTo(id, index.tableId)).toBe(true));
  }
  for (const fk of metadata.foreignKeys) {
    expect(relationalIds.has(fk.sourceTableId)).toBe(true);
    expect(relationalIds.has(fk.targetTableId)).toBe(true);
    expect(fk.sourceColumnIds).toHaveLength(fk.targetColumnIds.length);
    fk.sourceColumnIds.forEach((id) => expect(belongsTo(id, fk.sourceTableId)).toBe(true));
    fk.targetColumnIds.forEach((id) => expect(belongsTo(id, fk.targetTableId)).toBe(true));
  }
  // Dependencies (GPTWEB-25): optional, but when present they stay inside this collection and inside the declared capability.
  const kindOf = new Map(metadata.objects.map((object) => [object.id, object.kind]));
  const dependencyKinds = new Set<SchemaObjectKind>([...(capabilities.dependencies?.catalog ?? []), ...(capabilities.dependencies?.parsed ?? [])]);
  expect(new Set((metadata.dependencies ?? []).map((edge) => edge.id)).size, "dependency ids are unique").toBe((metadata.dependencies ?? []).length);
  for (const edge of metadata.dependencies ?? []) {
    expect(edge.id).toBe(dependencyId(edge.sourceObjectId, edge.targetObjectId));
    expect(objectIds.has(edge.sourceObjectId), `dependency source ${edge.sourceObjectId} is a returned object`).toBe(true);
    expect(objectIds.has(edge.targetObjectId), `dependency target ${edge.targetObjectId} is a returned object`).toBe(true);
    expect(edge.sourceObjectId).not.toBe(edge.targetObjectId);
    expect(dependencyKinds.has(kindOf.get(edge.sourceObjectId)!), `dependency source kind ${kindOf.get(edge.sourceObjectId)} is declared`).toBe(true);
  }
  if (!capabilities.foreignKeys) {
    expect(metadata.foreignKeys).toEqual([]);
  }
  if (!capabilities.indexes) {
    expect(metadata.indexes).toEqual([]);
  }
}
