import { describe, expect, it } from "vitest";
import { describeDatabaseAdapterContract } from "@gptdba/core/testing";
import { OracleAdapter } from "../src/oracleAdapter";
import { FakeOracleConnection, ORACLE_PASSWORD, fakeOracleDriver, oracleProbe } from "./support/fakeOracle";

const spec = { host: "ora.local", port: 1521, database: "XEPDB1" };
const credentials = { username: "app", password: ORACLE_PASSWORD };

describeDatabaseAdapterContract(
  "Oracle (mocked driver)",
  (scenario) => new OracleAdapter({ loadDriver: () => fakeOracleDriver(scenario) }),
  {
    spec,
    credentials,
    scenarios: { unreachable: true, hang: true, queryFails: true, hangQuery: true, lateConnect: true, permissionDenied: true },
    probe: oracleProbe,
    expectedObjectIds: ["table:APP.CUSTOMERS", "table:APP.ORDERS", "table:APP.ORDER_SUMMARY", "package:APP.ORDERS_PKG", "trigger:APP.ORDERS_TRG"],
    sourceRequest: { schemaName: "APP", objectName: "ORDERS", objectKind: "table" },
    previewRequest: { schemaName: "APP", tableName: "ORDERS", limit: 3 },
  },
);

describe("OracleAdapter specifics", () => {
  const adapter = () => new OracleAdapter({ loadDriver: () => fakeOracleDriver("ok") });

  it("collects views, packages and triggers with the Oracle version", async () => {
    const metadata = await adapter().collect(spec, credentials);

    expect(metadata.server?.version).toBe("19c Enterprise Edition Release 19.0.0.0.0");
    expect(metadata.objects.find((object) => object.id === "table:APP.ORDER_SUMMARY")?.kind).toBe("view");
    expect(metadata.objects.map((object) => object.kind)).toEqual(expect.arrayContaining(["package", "trigger", "sequence", "procedure"]));
  });

  it("reports the server version through getServerInfo", async () => {
    expect(await adapter().getServerInfo(spec, credentials)).toEqual({
      adapterId: "oracle",
      version: "19c Enterprise Edition Release 19.0.0.0.0",
    });
  });

  it("always closes the connection and quotes identifiers in the preview", async () => {
    FakeOracleConnection.instances = [];
    await adapter().previewData(spec, credentials, { schemaName: 'we"ird', tableName: "T", limit: 2 });

    const [connection] = FakeOracleConnection.instances;
    expect(connection.statements[0].sql).toBe('select * from "we""ird"."T" fetch first 3 rows only');
    expect(connection.closed).toBeGreaterThan(0);
  });

  it("builds the connect string from host, port and service name", async () => {
    let seen: unknown;
    const driver = fakeOracleDriver("ok");
    const oracle = new OracleAdapter({
      loadDriver: () => ({ ...driver, getConnection: (config) => ((seen = config), driver.getConnection(config)) }),
    });
    await oracle.getServerInfo(spec, credentials);

    expect(seen).toEqual({ user: "app", password: ORACLE_PASSWORD, connectString: "ora.local:1521/XEPDB1" });
  });

  it("derives the driver connect timeout from the operation timeout, so a pending connect cannot outlive it", async () => {
    const seen: { connectTimeout?: number; transportConnectTimeout?: number }[] = [];
    const driver = fakeOracleDriver("ok");
    const oracle = new OracleAdapter({
      loadDriver: () => ({ ...driver, getConnection: (config) => (seen.push(config), driver.getConnection(config)) }),
    });
    await oracle.getServerInfo(spec, credentials, { timeoutMs: 2500 });
    await oracle.getServerInfo(spec, credentials);

    expect(seen[0]).toMatchObject({ connectTimeout: 3, transportConnectTimeout: 3 });
    expect(seen[1].connectTimeout).toBeUndefined();
  });

  it("reports statement failures as QUERY_FAILED with the ORA code and no password", async () => {
    const failing = new OracleAdapter({ loadDriver: () => fakeOracleDriver("queryFails") });

    const error = await failing.collect(spec, credentials).catch((caught: unknown) => caught as Error & { causeCode?: string; code?: string });
    expect(error).toMatchObject({ code: "QUERY_FAILED", causeCode: "ORA-00942" });
    expect(error.message).not.toContain("ORA-00942");
    expect(error.message).not.toContain(ORACLE_PASSWORD);
  });

  it("masks the password in connection errors", async () => {
    const failing = new OracleAdapter({ loadDriver: () => fakeOracleDriver("unreachable") });

    const error = await failing.collect(spec, credentials).catch((caught: unknown) => caught as Error & { causeCode?: string });
    expect(error.message).not.toContain(ORACLE_PASSWORD);
    expect(error.message).not.toContain("ORA-01017");
    expect(error).toMatchObject({ code: "CONNECTION_FAILED", causeCode: "ORA-01017", messageKey: "errors.authenticationFailed" });
  });

  it("keeps a throwing getConnection call inside the classified connect phase", async () => {
    const driver = fakeOracleDriver("ok");
    const broken = new OracleAdapter({
      loadDriver: () => ({
        ...driver,
        getConnection: () => {
          throw new Error("sync failure for user app at 10.1.2.3");
        },
      }),
    });

    const error = await broken.getServerInfo(spec, credentials).catch((caught: unknown) => caught as Error);
    expect(error).toMatchObject({ code: "CONNECTION_FAILED" });
    expect(error.message).not.toMatch(/10\.1\.2\.3|sync failure/);
  });

  it("treats a missing oracledb driver as a connection failure, not a crash", async () => {
    const missing = new OracleAdapter({
      loadDriver: () => {
        throw new Error("Cannot find module 'oracledb'");
      },
    });

    await expect(missing.getServerInfo(spec, credentials)).rejects.toMatchObject({ code: "CONNECTION_FAILED" });
  });
});
