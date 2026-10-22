import { describe, expect, it } from "vitest";
import { describeDatabaseAdapterContract } from "@gptdba/core/testing";
import { PostgresAdapter } from "../src/postgresAdapter";
import { FakePostgresClient, PG_PASSWORD, fakePostgresFactory, postgresProbe } from "./support/fakePostgres";

const spec = { host: "db.local", port: 5432, database: "shop" };
const credentials = { username: "app", password: PG_PASSWORD };

describeDatabaseAdapterContract(
  "PostgreSQL (mocked driver)",
  (scenario) => new PostgresAdapter({ createClient: fakePostgresFactory(scenario) }),
  {
    spec,
    credentials,
    scenarios: { unreachable: true, hang: true, queryFails: true, hangQuery: true, lateConnect: true, permissionDenied: true },
    probe: postgresProbe,
    expectedObjectIds: ["table:orders", "table:customers", "table:order_summary", "function:public.refresh_orders()", "sequence:public.order_seq"],
    sourceRequest: { schemaName: "public", objectName: "orders", objectKind: "table" },
    previewRequest: { schemaName: "public", tableName: "customers", limit: 3 },
  },
);

describe("PostgresAdapter specifics", () => {
  const adapter = () => new PostgresAdapter({ createClient: fakePostgresFactory("ok") });

  it("maps connection spec and credentials onto the client config and closes the client", async () => {
    FakePostgresClient.instances = [];
    await adapter().collect({ ...spec, options: { ssl: true } }, credentials);

    const [client] = FakePostgresClient.instances;
    expect(client.config).toEqual({ host: "db.local", port: 5432, database: "shop", user: "app", password: PG_PASSWORD, ssl: true });
    expect(client.ended).toBeGreaterThan(0);
  });

  it("collects the same normalized shape as before (public ids, view kind, version)", async () => {
    const metadata = await adapter().collect(spec, credentials);

    expect(metadata.catalog).toEqual({ id: "catalog:shop", name: "shop" });
    expect(metadata.server).toEqual({ adapterId: "postgres", displayName: "PostgreSQL", version: "15.4 (Debian)" });
    expect(metadata.objects.map((object) => `${object.kind}:${object.id}`).sort()).toEqual([
      "function:function:public.refresh_orders()",
      "sequence:sequence:public.order_seq",
      "table:table:customers",
      "table:table:orders",
      "view:table:order_summary",
    ]);
    expect(metadata.foreignKeys).toHaveLength(1);
    expect(metadata.indexes).toHaveLength(1);
  });

  it("leaves TOAST tables out of the index query (their indexes would reference tables that are never collected)", async () => {
    FakePostgresClient.instances = [];
    await adapter().collect(spec, credentials);

    const indexQuery = FakePostgresClient.instances[0].queries.find((query) => query.sql.includes("from pg_index"));
    expect(indexQuery?.sql).toContain("'pg_toast'");
  });

  it("reports the server version through getServerInfo", async () => {
    expect(await adapter().getServerInfo(spec, credentials)).toEqual({ adapterId: "postgres", version: "15.4 (Debian)" });
  });

  it("refuses trigger and package source explicitly instead of returning an empty string", async () => {
    for (const objectKind of ["trigger", "package"] as const) {
      await expect(adapter().getObjectSource(spec, credentials, { schemaName: "public", objectName: "x", objectKind })).rejects.toMatchObject({
        code: "UNSUPPORTED_CAPABILITY",
      });
    }
  });

  it("quotes identifiers and clamps the preview limit", async () => {
    FakePostgresClient.instances = [];
    const preview = await adapter().previewData(spec, credentials, { schemaName: 'we"ird', tableName: "t", limit: 1000 });

    const [client] = FakePostgresClient.instances;
    expect(client.queries[0]).toEqual({ sql: 'select * from "we""ird"."t" limit $1', params: [101] });
    expect(preview).toMatchObject({ limit: 100, truncated: false });
  });

  it("closes the client when the operation is cancelled mid-flight", async () => {
    FakePostgresClient.instances = [];
    const hanging = new PostgresAdapter({ createClient: fakePostgresFactory("hang") });
    const controller = new AbortController();
    const pending = hanging.collect(spec, credentials, { signal: controller.signal });
    controller.abort();

    await expect(pending).rejects.toMatchObject({ code: "OPERATION_CANCELLED" });
    expect(FakePostgresClient.instances[0].ended).toBeGreaterThan(0);
  });

  it("derives the client connection timeout from the operation timeout", async () => {
    FakePostgresClient.instances = [];
    await adapter().getServerInfo(spec, credentials, { timeoutMs: 2500 });
    await adapter().getServerInfo(spec, credentials);

    expect(FakePostgresClient.instances[0].config.connectionTimeoutMillis).toBe(2500);
    expect(FakePostgresClient.instances[1].config.connectionTimeoutMillis).toBeUndefined();
  });

  it("reports statement failures as QUERY_FAILED with the SQLSTATE and no password", async () => {
    const failing = new PostgresAdapter({ createClient: fakePostgresFactory("queryFails") });

    const error = await failing.collect(spec, credentials).catch((caught: unknown) => caught as Error & { causeCode?: string; code?: string });
    expect(error).toMatchObject({ code: "QUERY_FAILED", causeCode: "42P01" });
    expect(error.message).not.toContain(PG_PASSWORD);
  });

  it("masks the password in connection errors and keeps only the driver error code", async () => {
    const failing = new PostgresAdapter({ createClient: fakePostgresFactory("unreachable") });

    const error = await failing.collect(spec, credentials).catch((caught: unknown) => caught as Error & { causeCode?: string });
    expect(error.message).not.toContain('"app"');
    expect(error.message).not.toContain(PG_PASSWORD);
    expect(error).toMatchObject({ code: "CONNECTION_FAILED", causeCode: "28P01", messageKey: "errors.authenticationFailed" });
  });

  it("keeps a throwing client constructor inside the classified connect phase", async () => {
    const broken = new PostgresAdapter({
      createClient: () => {
        throw Object.assign(new Error("bad config for user app at 10.1.2.3"), { code: "ERR_INVALID_ARG_TYPE" });
      },
    });

    const error = await broken.getServerInfo(spec, credentials).catch((caught: unknown) => caught as Error);
    expect(error).toMatchObject({ code: "CONNECTION_FAILED" });
    expect(error.message).not.toMatch(/10\.1\.2\.3|bad config/);
    const probe = await broken.testConnection(spec, credentials);
    expect(probe.ok).toBe(false);
    expect(probe.message).not.toMatch(/10\.1\.2\.3|bad config/);
  });
});
