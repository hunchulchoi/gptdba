import { randomBytes } from "node:crypto";
import { createConnection } from "mariadb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeDatabaseAdapterContract } from "@gptdba/core/testing";
import { MariadbAdapter, quoteMariadbIdentifier } from "../src/mariadbAdapter";
import { buildMariadbSeedStatements } from "./support/mariadbSeed";

/**
 * Seeded tests run against GPTDBA_TEST_MARIADB_ADMIN_URL (mariadb://user:pass@host:3306; an account with ALL on
 * `gptdba_test_%` only) and fall back to GPTDBA_TEST_MARIADB_URL. The account must be allowed to CREATE/DROP DATABASE:
 * a throwaway `gptdba_test_<rand>` database is created and always dropped. Without that privilege the seeded tests
 * are skipped. The read-only checks (permission denied, shared contract) always use GPTDBA_TEST_MARIADB_URL, the
 * account that must NOT be able to write.
 */
const url = process.env.GPTDBA_TEST_MARIADB_URL;
const adminUrl = process.env.GPTDBA_TEST_MARIADB_ADMIN_URL;
const db = `gptdba_test_${randomBytes(6).toString("hex")}`;

function parse(connectionUrl: string) {
  const parsed = new URL(connectionUrl);
  return {
    spec: { host: parsed.hostname, port: Number(parsed.port || 3306), database: decodeURIComponent(parsed.pathname.slice(1)) },
    credentials: { username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) },
  };
}

const { spec, credentials } = parse(url ?? "mariadb://u:p@localhost");
const writer = parse(adminUrl ?? url ?? "mariadb://u:p@localhost");
/** The restricted (read-only) account: the one whose denials the permission tests below are about. */
const restricted = () => createConnection({ host: spec.host, port: spec.port, user: credentials.username, password: credentials.password });
const admin = () => createConnection({ host: writer.spec.host, port: writer.spec.port, user: writer.credentials.username, password: writer.credentials.password });

describe.skipIf(!(adminUrl ?? url))("MariaDB adapter against a real server", () => {
  const adapter = () => new MariadbAdapter();
  let created = false;
  let seeded = false;

  beforeAll(async () => {
    const connection = await admin();
    try {
      const [createDatabase, ...seed] = buildMariadbSeedStatements(db);
      try {
        await connection.query(createDatabase);
      } catch (error) {
        if ((error as { errno?: number }).errno === 1044 || (error as { errno?: number }).errno === 1227) {
          return; // no CREATE DATABASE privilege: leave `seeded` false
        }
        throw error;
      }
      created = true;
      for (const statement of seed) {
        await connection.query(statement);
      }
      seeded = true;
    } finally {
      await connection.end();
    }
  });

  afterAll(async () => {
    if (!created) {
      return;
    }
    const connection = await admin();
    try {
      await connection.query(`DROP DATABASE IF EXISTS ${quoteMariadbIdentifier(db)}`);
    } finally {
      await connection.end();
    }
  });

  it("collects every object kind, keys and indexes from the throwaway database", async (context) => {
    context.skip(!seeded, "account cannot CREATE DATABASE");
    const metadata = await adapter().collect(writer.spec, writer.credentials);
    const kinds = Object.fromEntries(metadata.objects.map((object) => [object.id, object.kind]));

    expect(kinds).toMatchObject({
      [`table:${db}.parent`]: "table",
      [`table:${db}.child`]: "table",
      [`table:${db}.parent_names`]: "view",
      [`sequence:${db}.parent_seq`]: "sequence",
      [`function:${db}.touch`]: "function",
      [`procedure:${db}.touch`]: "procedure",
      [`trigger:${db}.parent_bi`]: "trigger",
    });
    expect(metadata.columns.some((column) => column.tableId === `table:${db}.parent_seq`)).toBe(false);
    expect(metadata.objects.find((object) => object.id === `table:${db}.parent`)).toMatchObject({ comment: "Parent rows" });
    expect(metadata.primaryKeys.find((key) => key.tableId === `table:${db}.child`)?.columnIds).toEqual([`column:${db}.child.id`, `column:${db}.child.line`]);
    expect(metadata.foreignKeys.filter((fk) => fk.sourceTableId === `table:${db}.child`)).toEqual([
      expect.objectContaining({ name: "child_parent_fk", targetTableId: `table:${db}.parent` }),
    ]);
    expect(metadata.indexes.some((index) => index.name === "child_parent_idx")).toBe(true);
    expect(metadata.schemas.map((schema) => schema.name)).not.toContain("mysql");
  });

  it("returns source for each kind and a limited read-only preview", async (context) => {
    context.skip(!seeded, "account cannot CREATE DATABASE");
    for (const [objectKind, objectName] of [["table", "parent"], ["view", "parent_names"], ["sequence", "parent_seq"], ["function", "touch"], ["procedure", "touch"], ["trigger", "parent_bi"]] as const) {
      const source = await adapter().getObjectSource(writer.spec, writer.credentials, { schemaName: db, objectName, objectKind });
      expect(source.length, objectKind).toBeGreaterThan(0);
    }

    const preview = await adapter().previewData(writer.spec, writer.credentials, { schemaName: db, tableName: "parent", limit: 2 });
    expect(preview).toMatchObject({ columns: ["id", "name"], limit: 2, truncated: true });
    expect(preview.rows).toHaveLength(2);
  });
});

describe.skipIf(!url)("MariaDB permission denied against a real server (GPTWEB-36)", () => {
  it("maps SHOW CREATE on mysql.user to PERMISSION_DENIED without leaking account or host", async (context) => {
    const probe = await restricted();
    let canRead = false;
    try {
      await probe.query("SHOW CREATE TABLE `mysql`.`user`");
      canRead = true;
    } catch {
      // denied (or otherwise unreadable): the scenario this test needs
    } finally {
      await probe.end();
    }
    context.skip(canRead, "account can read mysql.user: no permission failure to observe");

    const error = await new MariadbAdapter()
      .getObjectSource(spec, credentials, { schemaName: "mysql", objectName: "user", objectKind: "table" })
      .then(() => undefined, (caught: unknown) => caught as Error & { code?: string; operation?: string; causeCode?: string });

    expect(error).toMatchObject({ code: "PERMISSION_DENIED", operation: "source", causeCode: "ER_TABLEACCESS_DENIED_ERROR" });
    const json = JSON.stringify(error);
    for (const text of [error!.message, json]) {
      expect(text).not.toContain(credentials.username);
      expect(text).not.toContain(credentials.password);
      expect(text).not.toContain(spec.host);
      expect(text).not.toMatch(/\d+\.\d+\.\d+\.\d+/);
      expect(text.toLowerCase()).not.toContain("denied to user");
    }
    console.info("GPTWEB-36 safe error JSON:", json);
  });

  it("still returns source for readable tables and views in the configured database", async (context) => {
    const metadata = await new MariadbAdapter().collect(spec, credentials);
    const schemaName = metadata.schemas.find((schema) => schema.name === spec.database)?.name;
    const objects = metadata.objects.filter((object) => object.schemaId.endsWith(schemaName ?? "\0") || metadata.schemas.find((s) => s.id === object.schemaId)?.name === spec.database);
    const table = objects.find((object) => object.kind === "table");
    const view = objects.find((object) => object.kind === "view");
    context.skip(!table, "configured database has no table");
    for (const object of [table, view]) {
      if (!object) continue;
      const source = await new MariadbAdapter().getObjectSource(spec, credentials, { schemaName: spec.database, objectName: object.name, objectKind: object.kind as "table" | "view" });
      expect(source.length, `${object.kind} ${object.name}`).toBeGreaterThan(0);
    }
  });
});

describeDatabaseAdapterContract(
  "MariaDB (real server)",
  () => new MariadbAdapter(),
  {
    spec,
    credentials,
    scenarios: { unreachable: false, hang: false },
    previewRequest: undefined,
  },
  !url,
);
