import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client as PgClient } from "pg";
import { createConnection as createMariadbConnection } from "mariadb";
import ExcelJS from "exceljs";
import type { EnvComparisonDto, EnvComparisonObjectResponse, EnvComparisonResultResponse } from "@gptdba/core";
import { createDefaultAdapterRegistry } from "@gptdba/adapters";
import { Stack, createUser, login, makeStack, request } from "../support/authStack";
import { SourceUrl, collectAndWait, createConnectionVia, parseSourceUrl } from "../support/e2eSource";
import { hasTestDatabase } from "../support/pgTestDb";

/**
 * GPTWEB-27 acceptance against real databases: two throwaway schemas (PostgreSQL) / databases (MariaDB) named
 * `gptdba_test_<hex>_dev` and `_prod` hold the "same" application with deliberate differences. Two connections to the
 * SAME server are registered; exclusion rules make each see only its own schema, and the schema map dev -> prod
 * lines them up. The exact difference list is asserted. Always dropped afterwards.
 */
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const enc = encodeURIComponent;
const PW = "Sup3r-Unique-Db-Password!";

/** Rules that keep only objects whose schema starts with `prefix` (same helper as the GPTWEB-22 suite). */
function onlyPrefix(prefix: string): string[] {
  return Array.from(prefix, (char, i) => `^${prefix.slice(0, i)}[^${char}]`);
}

interface Env {
  label: string;
  adapterId: string;
  dev: string;
  prod: string;
  source: SourceUrl;
  dispose(): Promise<void>;
  /** `orders.customer_id` as this database reports the type in dev and in prod. */
  customerIdType: { dev: string; prod: string };
  /** Index/FK keys expected on `orders` (dev -> prod). */
  ordersKeys: Array<[type: string, name: string, change: string, from: string | null, to: string | null]>;
  /** Names of the unchanged objects. */
  unchanged: string[];
}

const hex = () => randomBytes(4).toString("hex");

// ── PostgreSQL ──────────────────────────────────────────────────────────────────────────────────────────────────
const pgUrl = process.env.GPTDBA_TEST_DATABASE_URL;

const pgStatements = (s: string, env: "dev" | "prod"): string[] => {
  const dev = env === "dev";
  return [
    `create schema "${s}"`,
    `create table "${s}".customers (id integer primary key, name varchar(50) not null${dev ? ", legacy_code text" : ""})`,
    `create table "${s}".orders (id integer primary key, customer_id ${dev ? "integer" : "bigint"} not null, total numeric(10,2) not null, status varchar(20))`,
    ...(dev ? [`alter table "${s}".orders add constraint orders_customer_fk foreign key (customer_id) references "${s}".customers (id)`] : []),
    `create index orders_status_ix on "${s}".orders (status${dev ? "" : ", total"})`,
    `create table "${s}".same_table (id integer primary key, v text)`,
    `comment on column "${s}".same_table.v is '${dev ? "개발 설명" : "prod comment"}'`,
    ...(dev ? [`create table "${s}".only_dev (id integer primary key)`] : [`create table "${s}".audit_log (id integer primary key, at timestamp)`]),
    // a routine whose identity signature mentions the schema's own type
    `create type "${s}".mood as enum ('ok', 'bad')`,
    `create function "${s}".mood_fn(m "${s}".mood) returns integer language sql as 'select 1'`,
  ];
};

async function provisionPostgres(): Promise<Env> {
  const prefix = `gptdba_test_${hex()}`;
  const dev = `${prefix}_dev`;
  const prod = `${prefix}_prod`;
  const client = new PgClient({ connectionString: pgUrl });
  await client.connect();
  const dispose = async () => {
    try {
      await client.query(`drop schema if exists "${dev}" cascade`);
      await client.query(`drop schema if exists "${prod}" cascade`);
    } finally {
      await client.end().catch(() => undefined);
    }
  };
  try {
    for (const statement of pgStatements(dev, "dev")) await client.query(statement);
    for (const statement of pgStatements(prod, "prod")) await client.query(statement);
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    label: "PostgreSQL",
    adapterId: "postgres",
    dev,
    prod,
    source: parseSourceUrl(pgUrl!, 5432),
    dispose,
    customerIdType: { dev: "integer", prod: "bigint" },
    ordersKeys: [
      ["foreignKey", "orders_customer_fk", "removed", "(customer_id) → DEV.customers(id)", null],
      ["index", "orders_status_ix", "changed", "(status)", "(status, total)"],
    ],
    unchanged: ["mood_fn", "same_table"],
  };
}

// ── MariaDB ─────────────────────────────────────────────────────────────────────────────────────────────────────
const mariaUrl = process.env.GPTDBA_TEST_MARIADB_ADMIN_URL;

const mariaStatements = (d: string, env: "dev" | "prod"): string[] => {
  const dev = env === "dev";
  return [
    `CREATE DATABASE \`${d}\``,
    `CREATE TABLE \`${d}\`.customers (id INT PRIMARY KEY, name VARCHAR(50) NOT NULL${dev ? ", legacy_code TEXT" : ""}) ENGINE=InnoDB`,
    `CREATE TABLE \`${d}\`.orders (id INT PRIMARY KEY, customer_id ${dev ? "INT" : "BIGINT"} NOT NULL, total DECIMAL(10,2) NOT NULL, status VARCHAR(20)${dev ? ", CONSTRAINT orders_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id)" : ""}) ENGINE=InnoDB`,
    `CREATE INDEX orders_status_ix ON \`${d}\`.orders (status${dev ? "" : ", total"})`,
    `CREATE TABLE \`${d}\`.same_table (id INT PRIMARY KEY, v TEXT COMMENT '${dev ? "개발 설명" : "prod comment"}') ENGINE=InnoDB`,
    dev ? `CREATE TABLE \`${d}\`.only_dev (id INT PRIMARY KEY) ENGINE=InnoDB` : `CREATE TABLE \`${d}\`.audit_log (id INT PRIMARY KEY, at TIMESTAMP NULL) ENGINE=InnoDB`,
    `CREATE FUNCTION \`${d}\`.one() RETURNS INT DETERMINISTIC RETURN 1`,
  ];
};

async function provisionMariadb(): Promise<Env> {
  const prefix = `gptdba_test_${hex()}`;
  const dev = `${prefix}_dev`;
  const prod = `${prefix}_prod`;
  const source = parseSourceUrl(mariaUrl!, 3306);
  const connection = await createMariadbConnection({ host: source.host, port: source.port, user: source.username, password: source.password, ...(source.ssl ? { ssl: true } : {}) });
  const dispose = async () => {
    try {
      for (const name of [dev, prod]) {
        await connection.query(`DROP DATABASE IF EXISTS \`${name}\``);
      }
    } finally {
      await connection.end().catch(() => undefined);
    }
  };
  try {
    for (const statement of mariaStatements(dev, "dev")) await connection.query(statement);
    for (const statement of mariaStatements(prod, "prod")) await connection.query(statement);
  } catch (error) {
    await dispose().catch(() => undefined);
    throw error;
  }
  return {
    label: "MariaDB",
    adapterId: "mariadb",
    dev,
    prod,
    source: { ...source, database: dev },
    dispose,
    customerIdType: { dev: "int(11)", prod: "bigint(20)" },
    ordersKeys: [
      ["foreignKey", "orders_customer_fk", "removed", "(customer_id) → DEV.customers(id)", null],
      ["index", "orders_customer_fk", "removed", "(customer_id)", null],
      ["index", "orders_status_ix", "changed", "(status)", "(status, total)"],
    ],
    unchanged: ["one", "same_table"],
  };
}

const ENVS: Array<{ key: string; missing: string[]; provision: () => Promise<Env> }> = [
  { key: "postgres", missing: [...(pgUrl ? [] : ["GPTDBA_TEST_DATABASE_URL"])], provision: provisionPostgres },
  { key: "mariadb", missing: [...(mariaUrl ? [] : ["GPTDBA_TEST_MARIADB_ADMIN_URL"]), ...(hasTestDatabase ? [] : ["GPTDBA_TEST_DATABASE_URL (application store)"])], provision: provisionMariadb },
];

describe.each(ENVS.map((e) => [e.key, e] as const))("environment comparison acceptance: %s", (_key, def) => {
  const unavailable = def.missing.length > 0 || !hasTestDatabase;
  let env: Env;
  let s: Stack;
  let root: string;
  let devId: string;
  let prodId: string;
  let comparison: EnvComparisonDto;

  const names = (r: EnvComparisonResultResponse) => r.objects.map((o) => `${o.change}:${o.name}`);
  const result = (query = "", id = comparison.id) => request(s, "GET", `/comparisons/${id}/result${query}`, { cookie: root });

  beforeAll(async () => {
    if (unavailable) {
      return;
    }
    env = await def.provision();
    s = await makeStack("postgres", { adapters: createDefaultAdapterRegistry(), runner: { timeoutMs: 120_000 }, sourceTimeoutMs: 60_000, testTimeoutMs: 30_000 });
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
    devId = await createConnectionVia(s, root, env.adapterId, `cmp-dev-${env.adapterId}`, env.source);
    prodId = await createConnectionVia(s, root, env.adapterId, `cmp-prod-${env.adapterId}`, env.source);
    for (const [cid, schema] of [[devId, env.dev], [prodId, env.prod]] as const) {
      const put = await request(s, "PUT", `/connections/${cid}/exclusions`, { cookie: root, body: { tableIds: [], patterns: onlyPrefix(schema) } });
      expect(put.status, JSON.stringify(put.body)).toBe(200);
      const { detail } = await collectAndWait(s, root, cid, 2);
      expect(detail.status, JSON.stringify({ code: detail.errorCode })).toBe("succeeded");
    }
    await s.runner.idle();
    const created = await request(s, "POST", "/comparisons", { cookie: root, body: { name: "dev vs prod", baseConnectionId: devId, targetConnectionId: prodId, schemaMap: [{ base: env.dev, target: env.prod }] } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    comparison = created.body as EnvComparisonDto;
  });
  afterAll(async () => {
    try {
      await s?.runner.idle();
      await s?.cleanup();
    } finally {
      await env?.dispose();
    }
  });

  it.skipIf(unavailable)("each connection sees only its own schema", async () => {
    for (const [cid, schema, other] of [[devId, env.dev, env.prod], [prodId, env.prod, env.dev]] as const) {
      const objects = (await request(s, "GET", `/connections/${cid}/objects?limit=1000`, { cookie: root })).body.objects as Array<{ id: string }>;
      expect(objects.length).toBeGreaterThan(0);
      expect(objects.every((o) => o.id.includes(`.${schema}`) || o.id.includes(`:${schema}.`))).toBe(true);
      expect(objects.some((o) => o.id.includes(other))).toBe(false);
    }
  });

  it.skipIf(unavailable)("lists exactly the deliberate differences between dev and prod through the schema map", async () => {
    const res = await result();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const body = res.body as EnvComparisonResultResponse;
    expect(names(body)).toEqual(["added:audit_log", "removed:only_dev", "changed:customers", "changed:orders"]);
    expect(body.summary).toEqual({ added: 1, removed: 1, changed: 2, unchanged: env.unchanged.length });
    const label = `${env.dev} → ${env.prod}`;
    expect(body.objects.every((o) => o.schemaName === label && o.kind === "table")).toBe(true);
    const ids = Object.fromEntries(body.objects.map((o) => [o.name, o.objectId]));
    expect(ids.audit_log).toContain(env.prod); // added: the target's id
    expect(ids.only_dev).toContain(env.dev);
    expect(ids.orders).toContain(env.dev); // changed: the base's id
    expect(ids.orders).not.toContain(env.prod);
    const byName = Object.fromEntries(body.objects.map((o) => [o.name, o]));
    expect(byName.customers).toMatchObject({ columns: { added: 0, removed: 1, changed: 0 }, keys: { added: 0, removed: 0, changed: 0 } });
    expect(byName.orders).toMatchObject({ columns: { added: 0, removed: 0, changed: 1 }, keys: { added: 0, removed: env.ordersKeys.filter((k) => k[2] === "removed").length, changed: 1 } });
    expect(res.raw).not.toContain(PW);
  });

  it.skipIf(unavailable)("shows the column, type, foreign key and index differences of an object", async () => {
    const orders = (await request(s, "GET", `/comparisons/${comparison.id}/result/objects/${enc(`table:${env.dev}.orders`)}`, { cookie: root })).body as EnvComparisonObjectResponse;
    expect(orders.columns).toEqual([{ name: "customer_id", change: "changed", fields: [{ field: "dataType", from: env.customerIdType.dev, to: env.customerIdType.prod }] }]);
    expect(orders.keys.map((k) => [k.type, k.name, k.change, k.from?.replace(env.dev, "DEV") ?? null, k.to])).toEqual(env.ordersKeys);

    const customers = (await request(s, "GET", `/comparisons/${comparison.id}/result/objects/${enc(`table:${env.dev}.customers`)}`, { cookie: root })).body as EnvComparisonObjectResponse;
    expect(customers.columns).toEqual([{ name: "legacy_code", change: "removed", fields: [] }]);

    const added = (await request(s, "GET", `/comparisons/${comparison.id}/result/objects/${enc(`table:${env.prod}.audit_log`)}`, { cookie: root })).body as EnvComparisonObjectResponse;
    expect(added.object.change).toBe("added");
    expect(added.columns.map((c) => [c.name, c.change])).toEqual([["at", "added"], ["id", "added"]]);

    for (const name of ["same_table"]) {
      const same = (await request(s, "GET", `/comparisons/${comparison.id}/result/objects/${enc(`table:${env.dev}.${name}`)}`, { cookie: root })).body as EnvComparisonObjectResponse;
      expect(same.unchanged).toBe(true);
    }
  });

  it.skipIf(unavailable)("treats a routine as unchanged although its signature or schema qualifier names the schema", async () => {
    const all = await request(s, "GET", `/connections/${devId}/objects?kind=function&limit=1000`, { cookie: root });
    expect((all.body.objects as Array<{ name: string }>).map((o) => o.name).sort()).toEqual(env.unchanged.filter((n) => n !== "same_table"));
    // none of the routines shows up in the difference list
    const kinds = (await result("?kind=function,procedure")).body as EnvComparisonResultResponse;
    expect(kinds.objects).toEqual([]);
  });

  it.skipIf(unavailable)("compares comments only when asked", async () => {
    const without = (await result()).body as EnvComparisonResultResponse;
    expect(without.objects.map((o) => o.name)).not.toContain("same_table");
    const withComments = await request(s, "POST", "/comparisons", { cookie: root, body: { name: "with comments", baseConnectionId: devId, targetConnectionId: prodId, schemaMap: [{ base: env.dev, target: env.prod }], options: { includeComments: true } } });
    const body = (await result("", withComments.body.id)).body as EnvComparisonResultResponse;
    expect(body.objects.map((o) => o.name)).toContain("same_table");
    expect(body.summary.unchanged).toBe(env.unchanged.length - 1);
  });

  it.skipIf(unavailable)("without the map, schemas of different names only add up as added/removed", async () => {
    const created = await request(s, "POST", "/comparisons", { cookie: root, body: { name: "no map", baseConnectionId: devId, targetConnectionId: prodId, schemaMap: [] } });
    const body = (await result("", created.body.id)).body as EnvComparisonResultResponse;
    expect(body.summary.changed).toBe(0);
    expect(body.summary.unchanged).toBe(0);
    expect(body.summary.added).toBeGreaterThan(0);
    expect(body.summary.removed).toBeGreaterThan(0);
  });

  it.skipIf(unavailable)("exports the difference list as Markdown and xlsx", async () => {
    const md = await s.app.inject({ method: "GET", url: `/api/v1/comparisons/${comparison.id}/export?format=md`, headers: { cookie: root, origin: "http://localhost:5173" } });
    expect(md.statusCode).toBe(200);
    expect(md.body).toContain("| 차이 요약 | 대상에만 1 · 기준에만 1 · 다름 2 · 같음 " + env.unchanged.length + " |");
    expect(md.body).toContain(`| 1 | 대상에만 | ${env.dev} → ${env.prod} | audit_log | table |`);
    expect(md.body).toContain("| legacy_code | 기준에만 |");
    expect(md.body).toContain(`| customer_id | 다름 | dataType | ${env.customerIdType.dev} | ${env.customerIdType.prod} |`);
    expect(md.body).not.toContain(PW);

    const xlsx = await s.app.inject({ method: "GET", url: `/api/v1/comparisons/${comparison.id}/export?format=xlsx`, headers: { cookie: root, origin: "http://localhost:5173" } });
    expect(xlsx.statusCode).toBe(200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx.rawPayload as never);
    expect(wb.worksheets).toHaveLength(5);
    expect(wb.worksheets[0].name).toBe("목록");
  });
});
