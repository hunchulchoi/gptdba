import { randomBytes } from "node:crypto";
import { createConnection } from "mariadb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeDatabaseAdapterContract } from "@gptdba/core/testing";
import { MariadbAdapter, quoteMariadbIdentifier } from "../src/mariadbAdapter";
import { buildMariadbSeedStatements } from "./support/mariadbSeed";

/**
 * Runs only when GPTDBA_TEST_MARIADB_URL (mariadb://user:pass@host:3306) is set. The account must be allowed to
 * CREATE/DROP DATABASE: a throwaway `gptdba_test_<rand>` database is created and always dropped. Without that
 * privilege the seeded tests are skipped and only the read-only contract below runs against the server.
 */
const url = process.env.GPTDBA_TEST_MARIADB_URL;
const db = `gptdba_test_${randomBytes(6).toString("hex")}`;

function parse(connectionUrl: string) {
  const parsed = new URL(connectionUrl);
  return {
    spec: { host: parsed.hostname, port: Number(parsed.port || 3306), database: decodeURIComponent(parsed.pathname.slice(1)) },
    credentials: { username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) },
  };
}

const { spec, credentials } = parse(url ?? "mariadb://u:p@localhost");
const admin = () => createConnection({ host: spec.host, port: spec.port, user: credentials.username, password: credentials.password });

describe.skipIf(!url)("MariaDB adapter against a real server", () => {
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
    const metadata = await adapter().collect(spec, credentials);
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
      const source = await adapter().getObjectSource(spec, credentials, { schemaName: db, objectName, objectKind });
      expect(source.length, objectKind).toBeGreaterThan(0);
    }

    const preview = await adapter().previewData(spec, credentials, { schemaName: db, tableName: "parent", limit: 2 });
    expect(preview).toMatchObject({ columns: ["id", "name"], limit: 2, truncated: true });
    expect(preview.rows).toHaveLength(2);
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
