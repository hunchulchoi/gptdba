import { randomBytes } from "node:crypto";
import { Client as PgClient } from "pg";
import { createConnection as createMariadbConnection } from "mariadb";
import type { SchemaObjectKind } from "@gptdba/core";
import { acceptanceStatements } from "../../../../packages/adapters/test/fixtures/acceptance/load";
import { SourceUrl, parseSourceUrl } from "../support/e2eSource";

/**
 * GPTWEB-22: the per-database half of the cross-database acceptance suite. The test file runs ONE flow for every
 * profile; everything that legitimately differs between databases lives here, in `deltas`, and is asserted explicitly
 * (never papered over by loose matching). The shared fixture is `packages/adapters/test/fixtures/acceptance/<dialect>.sql`.
 */

/** The same id escaping every adapter uses for names that are not `[A-Za-z0-9_]+` (spaces, quotes, non-ASCII...). */
export function seg(segment: string): string {
  if (/^[A-Za-z0-9_]+$/.test(segment)) {
    return segment;
  }
  let escaped = "~";
  for (const byte of new TextEncoder().encode(segment)) {
    const char = String.fromCharCode(byte);
    escaped += /^[A-Za-z0-9_]$/.test(char) ? char : `~${byte.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return escaped;
}

/** Conceptual objects every database must expose for the shared fixture: `kind:name`. */
export const SHARED_OBJECTS = [
  "table:customers",
  "table:Orders",
  "table:orders",
  "table:OrderItems",
  "table:categories",
  "table:audit_log",
  "table:Order Notes",
  "view:customer_orders",
  "sequence:order_seq",
  "function:order_total",
  "procedure:refresh_stats",
  "trigger:orders_bi",
] as const;

export interface Deltas {
  /** `kind:name` objects this database adds to the shared list (PostgreSQL: the trigger function; Oracle: the package). */
  extraObjects: string[];
  /** Id of a routine/trigger, which is where the identity rules differ (overloads, trigger scoping). */
  idOf(kind: SchemaObjectKind, schema: string, name: string, table?: string): string;
  /** Does `getObjectSource` exist for these kinds (the rest must be 422 UNSUPPORTED_CAPABILITY). */
  ddlKinds: SchemaObjectKind[];
  /** Kinds this database never collects (a "no such objects" answer is a capability, see GET /adapters). */
  uncollectedKinds: SchemaObjectKind[];
  /** Expression-only indexes: `dropped` = collected without the index (columns cannot be named), `listed` = present. */
  expressionIndex: { name: string; table: string; listed: boolean | "unverified" };
  /** Name of the primary key as the adapter reports it. */
  primaryKeyName(table: string): string | "generated";
  /** Does the catalog keep upper/lower case of unquoted names (Oracle folds to UPPER, PostgreSQL to lower; the fixture quotes everything). */
  caseNote: string;
  /** Free text for the results document. */
  schemaSemantics: string;
  /** Does a trigger object carry the table it fires on. */
  triggerCarriesTable: boolean;
}

export interface Provisioned {
  /** The throwaway schema (PostgreSQL schema, MariaDB database, Oracle user). Starts with `gptdba_test_`. */
  schema: string;
  /** Second schema that holds a table with the same name (`customers`), when the database has such a notion. */
  otherSchema?: string;
  source: SourceUrl;
  /** Runs DDL on the source to change it between two collections. */
  mutate(statement: string): Promise<void>;
  /** PostgreSQL only: takes SELECT on a fixture table away from the connecting account (the real insufficient-privilege case). */
  revokeSelect?(table: string): Promise<void>;
  grantSelect?(table: string): Promise<void>;
  dispose(): Promise<void>;
}

export interface AcceptanceProfile {
  key: "postgres" | "mariadb" | "oracle";
  adapterId: string;
  label: string;
  /** Missing environment variable names; empty = runs. */
  missing: string[];
  provision(): Promise<Provisioned>;
  deltas: Deltas;
  /** DDL that adds a column to `audit_log` (second collection must show it). */
  addColumnStatement(schema: string): string;
  /** GPTWEB-23: real DDL that changes the fixture between two collections (see the schema-changes step of the suite). Empty = not verified. */
  schemaChangeStatements(schema: string): string[];
  /** A name fragment the DDL of the table `Orders` must contain, in the quoting style of the database. */
  quotedOrdersInDdl: RegExp;
  /** Version pattern a successful connection test must report. */
  versionPattern: RegExp;
}

const hex = () => randomBytes(4).toString("hex");

// ── PostgreSQL ────────────────────────────────────────────────────────────────────────────────────────────────────
const pgUrl = process.env.GPTDBA_TEST_DATABASE_URL;

async function provisionPostgres(): Promise<Provisioned> {
  const schema = `gptdba_test_acc_${hex()}`;
  const source = parseSourceUrl(pgUrl!, 5432);
  const connect = async () => {
    const client = new PgClient({ connectionString: pgUrl });
    await client.connect();
    return client;
  };
  const client = await connect();
  try {
    for (const statement of acceptanceStatements("postgres", schema)) {
      await client.query(statement);
    }
  } catch (error) {
    await dropPostgres(client, schema);
    await client.end().catch(() => undefined);
    throw error;
  }
  const run = async (sql: string) => {
    await client.query(sql);
  };
  return {
    schema,
    otherSchema: `${schema}_b`,
    source,
    mutate: run,
    revokeSelect: (table) => run(`revoke select on table "${schema}"."${table}" from current_user`),
    grantSelect: (table) => run(`grant select on table "${schema}"."${table}" to current_user`),
    async dispose() {
      try {
        await dropPostgres(client, schema);
      } finally {
        await client.end().catch(() => undefined);
      }
    },
  };
}

async function dropPostgres(client: PgClient, schema: string): Promise<void> {
  await client.query(`drop schema if exists "${schema}" cascade`);
  await client.query(`drop schema if exists "${schema}_b" cascade`);
}

const postgresDeltas: Deltas = {
  extraObjects: ["function:orders_bi_fn"],
  idOf(kind, schema, name, table) {
    switch (kind) {
      case "function":
        return `function:${seg(schema)}.${seg(name)}(${name === "order_total" ? "integer,integer" : ""})`;
      case "procedure":
        return `procedure:${seg(schema)}.${seg(name)}()`;
      case "trigger":
        return `trigger:${seg(schema)}.${seg(table!)}.${seg(name)}`;
      default:
        return `${kind === "view" ? "table" : kind}:${seg(schema)}.${seg(name)}`;
    }
  },
  ddlKinds: ["table", "view", "procedure", "function", "sequence"],
  uncollectedKinds: ["package"],
  expressionIndex: { name: "customers_lower_email_ix", table: "customers", listed: false },
  primaryKeyName: (table) => `${table}_pkey`,
  caseNote: "Folds unquoted names to lower case; quoted names keep their case, so `Orders` and `orders` are two tables",
  schemaSemantics: "catalog = the database of the connection; schema = pg_namespace (several schemas per connection, same table name allowed in two schemas)",
  triggerCarriesTable: true,
};

// ── MariaDB ───────────────────────────────────────────────────────────────────────────────────────────────────────
const mariaUrl = process.env.GPTDBA_TEST_MARIADB_ADMIN_URL;

async function provisionMariadb(): Promise<Provisioned> {
  const database = `gptdba_test_acc_${hex()}`;
  const source = parseSourceUrl(mariaUrl!, 3306);
  const connect = () => createMariadbConnection({ host: source.host, port: source.port, user: source.username, password: source.password, ...(source.ssl ? { ssl: true } : {}) });
  const connection = await connect();
  const drop = async () => {
    for (const name of [database, `${database}_b`]) {
      await connection.query(`DROP DATABASE IF EXISTS \`${name}\``);
    }
  };
  try {
    for (const statement of acceptanceStatements("mariadb", database)) {
      await connection.query(statement);
    }
  } catch (error) {
    await drop().catch(() => undefined);
    await connection.end().catch(() => undefined);
    throw error;
  }
  return {
    schema: database,
    otherSchema: `${database}_b`,
    // The form requires a database name, but it is only the default database: collection covers every readable database.
    source: { ...source, database },
    async mutate(statement) {
      await connection.query(statement);
    },
    async dispose() {
      try {
        await drop();
      } finally {
        await connection.end().catch(() => undefined);
      }
    },
  };
}

const mariadbDeltas: Deltas = {
  extraObjects: [],
  idOf(kind, schema, name) {
    return `${kind === "view" ? "table" : kind}:${seg(schema)}.${seg(name)}`;
  },
  ddlKinds: ["table", "view", "procedure", "function", "trigger", "sequence"],
  uncollectedKinds: ["package"],
  expressionIndex: { name: "(none: MariaDB has no expression indexes)", table: "customers", listed: false },
  primaryKeyName: () => "PRIMARY",
  caseNote: "Case of table names follows lower_case_table_names (0 on the test server: `Orders` and `orders` are two tables; 1 or 2 would fold them)",
  schemaSemantics: "catalog = constant `def`; schema = database (a connection sees every database its account may read; SCHEMA == DATABASE)",
  triggerCarriesTable: false,
};

// ── Oracle ────────────────────────────────────────────────────────────────────────────────────────────────────────
const oracleUrl = process.env.GPTDBA_TEST_ORACLE_URL;
const ORACLE_PASSWORD = "Gptdba_Acc_1";

/**
 * NOT VERIFIED against a server: written for the day GPTDBA_TEST_ORACLE_URL (oracle://admin:pw@host:1521/SERVICE, an
 * account that may CREATE USER ... DROP USER) exists. The fixture user owns the objects and is the collecting account.
 */
async function provisionOracle(): Promise<Provisioned> {
  const user = `gptdba_test_acc_${hex()}`;
  const admin = parseSourceUrl(oracleUrl!, 1521);
  const oracledb = (await import("oracledb")).default;
  const connectString = `${admin.host}:${admin.port}/${admin.database}`;
  const connection = await oracledb.getConnection({ user: admin.username, password: admin.password, connectString });
  const drop = async () => {
    try {
      await connection.execute(`DROP USER "${user}" CASCADE`);
    } catch (error) {
      // Only "user does not exist" (ORA-01918: the fixture never got created) is fine; anything else may leave a user behind.
      const { errorNum, message } = error as { errorNum?: number; message?: string };
      if (errorNum !== 1918 && !/ORA-01918/.test(message ?? "")) {
        throw error;
      }
    }
  };
  try {
    for (const statement of acceptanceStatements("oracle", user)) {
      await connection.execute(statement);
    }
  } catch (error) {
    await drop();
    await connection.close().catch(() => undefined);
    throw error;
  }
  return {
    schema: user,
    source: { ...admin, username: `"${user}"`, password: ORACLE_PASSWORD },
    async mutate(statement) {
      await connection.execute(statement);
    },
    async dispose() {
      try {
        await drop();
      } finally {
        await connection.close().catch(() => undefined);
      }
    },
  };
}

const oracleDeltas: Deltas = {
  extraObjects: ["package:order_pkg"],
  idOf(kind, schema, name) {
    return `${kind === "view" ? "table" : kind}:${seg(schema)}.${seg(name)}`;
  },
  ddlKinds: ["table", "view", "procedure", "function", "package", "trigger", "sequence"],
  uncollectedKinds: [],
  expressionIndex: { name: "customers_upper_email_ix", table: "customers", listed: "unverified" },
  primaryKeyName: () => "generated",
  caseNote: "Folds unquoted names to UPPER case; the fixture quotes every name, so the case matches the other databases",
  schemaSemantics: "catalog = service name; schema = user (owner); one schema per owner, objects are reached through the owner name",
  triggerCarriesTable: false,
};

export const PROFILES: AcceptanceProfile[] = [
  {
    key: "postgres",
    adapterId: "postgres",
    label: "PostgreSQL",
    missing: pgUrl ? [] : ["GPTDBA_TEST_DATABASE_URL"],
    provision: provisionPostgres,
    deltas: postgresDeltas,
    addColumnStatement: (schema) => `alter table "${schema}".audit_log add column created_by text`,
    schemaChangeStatements: (schema) => [
      `alter table "${schema}".audit_log add column extra_flag integer`,
      `alter table "${schema}".categories alter column name type varchar(120)`,
      `alter table "${schema}"."Orders" alter column status set not null`,
      `alter table "${schema}".orders alter column memo set default 'n/a'`,
      `create index orders_memo_ix on "${schema}".orders (memo)`,
      `alter table "${schema}"."OrderItems" drop constraint orderitems_order_fk`,
      `create table "${schema}".shipments (id integer primary key)`,
      `drop table "${schema}"."Order Notes"`,
    ],
    quotedOrdersInDdl: /CREATE TABLE [^\n]*"Orders"/i,
    versionPattern: /^\d+\.\d+/,
  },
  {
    key: "mariadb",
    adapterId: "mariadb",
    label: "MariaDB",
    missing: mariaUrl ? [] : ["GPTDBA_TEST_MARIADB_ADMIN_URL"],
    provision: provisionMariadb,
    deltas: mariadbDeltas,
    addColumnStatement: (schema) => `ALTER TABLE \`${schema}\`.\`audit_log\` ADD COLUMN created_by VARCHAR(50)`,
    schemaChangeStatements: (schema) => [
      `ALTER TABLE \`${schema}\`.audit_log ADD COLUMN extra_flag INT`,
      `ALTER TABLE \`${schema}\`.categories MODIFY name VARCHAR(120)`,
      `ALTER TABLE \`${schema}\`.\`Orders\` MODIFY status VARCHAR(20) NOT NULL`,
      `ALTER TABLE \`${schema}\`.orders ALTER COLUMN memo SET DEFAULT 'n/a'`,
      `CREATE INDEX orders_memo_ix ON \`${schema}\`.orders (memo)`,
      `ALTER TABLE \`${schema}\`.\`OrderItems\` DROP FOREIGN KEY orderitems_order_fk`,
      `CREATE TABLE \`${schema}\`.shipments (id INT PRIMARY KEY) ENGINE=InnoDB`,
      `DROP TABLE \`${schema}\`.\`Order Notes\``,
    ],
    quotedOrdersInDdl: /CREATE TABLE `Orders`/i,
    versionPattern: /^\d+\.\d+\.\d+/,
  },
  {
    key: "oracle",
    adapterId: "oracle",
    label: "Oracle",
    missing: oracleUrl ? [] : ["GPTDBA_TEST_ORACLE_URL"],
    provision: provisionOracle,
    deltas: oracleDeltas,
    addColumnStatement: (schema) => `ALTER TABLE "${schema}"."audit_log" ADD ("created_by" VARCHAR2(50))`,
    // NOT VERIFIED: no Oracle server; the suite records a todo instead of guessing DDL.
    schemaChangeStatements: () => [],
    quotedOrdersInDdl: /CREATE TABLE "[^"]+"\."Orders"/i,
    versionPattern: /^\d+/,
  },
];
