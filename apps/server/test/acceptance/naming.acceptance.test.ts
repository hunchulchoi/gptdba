import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client as PgClient } from "pg";
import { createConnection as createMariadbConnection } from "mariadb";
import type { NamingViolationsResponse, TermColumnsResponse } from "@gptdba/core";
import { createDefaultAdapterRegistry } from "@gptdba/adapters";
import { Stack, createUser, login, makeStack, request } from "../support/authStack";
import { SourceUrl, collectAndWait, createConnectionVia, parseSourceUrl } from "../support/e2eSource";
import { hasTestDatabase } from "../support/pgTestDb";

/**
 * GPTWEB-28 acceptance against real databases: a throwaway schema (PostgreSQL) / database (MariaDB) named
 * `gptdba_test_<hex>_nm` holds a few tables whose column names and types deliberately break a small glossary. The
 * collected types decide what can be checked: both adapters report string lengths (`varchar(10)` / `VARCHAR(10)`), so
 * DOMAIN_MISMATCH sees a wrong length; only MariaDB reports numeric precision and scale (`decimal(15,2)`), the PostgreSQL
 * adapter says just `numeric`, so a numeric column is compared by family only there. When the collected type has no
 * length at all the message says that the length was not compared. Always dropped afterwards.
 */
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const enc = encodeURIComponent;
const hex = () => randomBytes(4).toString("hex");

/** Rules that keep only objects whose schema starts with `prefix` (same helper as the other acceptance suites). */
function onlyPrefix(prefix: string): string[] {
  return Array.from(prefix, (char, i) => `^${prefix.slice(0, i)}[^${char}]`);
}

interface Env {
  label: string;
  adapterId: string;
  schema: string;
  source: SourceUrl;
  dispose(): Promise<void>;
  /** Violations expected, as `object.column:rule`. */
  expected: string[];
  /** Type strings the adapter reports (documented: PostgreSQL has string lengths but no numeric precision or scale). */
  types: Record<string, string>;
  /** Does the DOMAIN_MISMATCH message of `orders.cust_no` carry the "length not compared" note. */
  noteOnOrdersCustNo: boolean;
}

const pgUrl = process.env.GPTDBA_TEST_DATABASE_URL;
const mariaUrl = process.env.GPTDBA_TEST_MARIADB_ADMIN_URL;

async function provisionPostgres(): Promise<Env> {
  const schema = `gptdba_test_${hex()}_nm`;
  const client = new PgClient({ connectionString: pgUrl });
  await client.connect();
  const dispose = async () => {
    try {
      await client.query(`drop schema if exists "${schema}" cascade`);
    } finally {
      await client.end().catch(() => undefined);
    }
  };
  try {
    await client.query(`create schema "${schema}"`);
    await client.query(`create table "${schema}".customer (cust_no varchar(10), cust_nm varchar(100), cus_nm varchar(100))`);
    await client.query(`create table "${schema}".orders (ord_dt varchar(8), sale_amt numeric(15,2), cust_no integer)`);
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    label: "PostgreSQL",
    adapterId: "postgres",
    schema,
    source: parseSourceUrl(pgUrl!, 5432),
    dispose,
    // sale_amt numeric(15,2) looks right to a checker that only sees the family: the adapter reports plain `numeric`.
    expected: ["customer.cust_no:DOMAIN_MISMATCH", "customer.cus_nm:NON_STANDARD_WORD", "orders.ord_dt:DOMAIN_MISMATCH", "orders.cust_no:DOMAIN_MISMATCH"],
    types: { "customer.cust_no": "VARCHAR(10)", "orders.sale_amt": "numeric", "orders.cust_no": "integer" },
    noteOnOrdersCustNo: true,
  };
}

async function provisionMariadb(): Promise<Env> {
  const schema = `gptdba_test_${hex()}_nm`;
  const source = parseSourceUrl(mariaUrl!, 3306);
  const connection = await createMariadbConnection({ host: source.host, port: source.port, user: source.username, password: source.password, ...(source.ssl ? { ssl: true } : {}) });
  const dispose = async () => {
    try {
      await connection.query(`DROP DATABASE IF EXISTS \`${schema}\``);
    } finally {
      await connection.end().catch(() => undefined);
    }
  };
  try {
    await connection.query(`CREATE DATABASE \`${schema}\``);
    await connection.query(`CREATE TABLE \`${schema}\`.customer (cust_no VARCHAR(10), cust_nm VARCHAR(100), cus_nm VARCHAR(100)) ENGINE=InnoDB`);
    await connection.query(`CREATE TABLE \`${schema}\`.orders (ord_dt VARCHAR(8), sale_amt DECIMAL(15,2), cust_no INT) ENGINE=InnoDB`);
  } catch (error) {
    await dispose().catch(() => undefined);
    throw error;
  }
  return {
    label: "MariaDB",
    adapterId: "mariadb",
    schema,
    source: { ...source, database: schema },
    dispose,
    expected: ["customer.cust_no:DOMAIN_MISMATCH", "customer.cus_nm:NON_STANDARD_WORD", "orders.ord_dt:DOMAIN_MISMATCH", "orders.sale_amt:DOMAIN_MISMATCH", "orders.cust_no:DOMAIN_MISMATCH"],
    types: { "customer.cust_no": "varchar(10)", "orders.sale_amt": "decimal(15,2)", "orders.cust_no": "int(11)" },
    noteOnOrdersCustNo: false,
  };
}

const ENVS: Array<{ key: string; missing: string[]; provision: () => Promise<Env> }> = [
  { key: "postgres", missing: [...(pgUrl ? [] : ["GPTDBA_TEST_DATABASE_URL"])], provision: provisionPostgres },
  { key: "mariadb", missing: [...(mariaUrl ? [] : ["GPTDBA_TEST_MARIADB_ADMIN_URL"]), ...(hasTestDatabase ? [] : ["GPTDBA_TEST_DATABASE_URL (application store)"])], provision: provisionMariadb },
];

describe.each(ENVS.map((e) => [e.key, e] as const))("naming rules acceptance: %s", (_key, def) => {
  const unavailable = def.missing.length > 0 || !hasTestDatabase;
  let env: Env;
  let s: Stack;
  let root: string;
  let cid: string;

  const violations = (res: { body: NamingViolationsResponse }) => res.body.violations.map((v) => `${v.objectName}.${v.columnName}:${v.rule}`);

  beforeAll(async () => {
    if (unavailable) {
      return;
    }
    env = await def.provision();
    s = await makeStack("postgres", { adapters: createDefaultAdapterRegistry(), runner: { timeoutMs: 120_000 }, sourceTimeoutMs: 60_000, testTimeoutMs: 30_000 });
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
    cid = await createConnectionVia(s, root, env.adapterId, `naming-${env.adapterId}`, env.source);
    const put = await request(s, "PUT", `/connections/${cid}/exclusions`, { cookie: root, body: { tableIds: [], patterns: onlyPrefix(env.schema) } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const { detail } = await collectAndWait(s, root, cid, 2);
    expect(detail.status, JSON.stringify({ code: detail.errorCode })).toBe("succeeded");
    await s.runner.idle();

    const word = (name: string, abbreviation: string, extra: { synonyms?: string[]; isClassWord?: boolean } = {}) => s.glossary.createWord({ name, abbreviation, ...extra });
    const cust = await word("고객", "CUST", { synonyms: ["CUS"] });
    const no = await word("번호", "NO", { isClassWord: true });
    const nm = await word("명", "NM", { synonyms: ["NAME"], isClassWord: true });
    const ord = await word("주문", "ORD");
    const dt = await word("일자", "DT", { isClassWord: true });
    const sale = await word("판매", "SALE");
    const amt = await word("금액", "AMT", { isClassWord: true });
    const noD = await s.glossary.createDomain({ name: "번호V20", group: "번호", dataType: "varchar", length: 20 });
    const nmD = await s.glossary.createDomain({ name: "명V100", group: "명", dataType: "varchar", length: 100 });
    const dtD = await s.glossary.createDomain({ name: "일자D", group: "일자", dataType: "date" });
    const amtD = await s.glossary.createDomain({ name: "금액N15", group: "금액", dataType: "numeric", length: 15, scale: 0 });
    await s.glossary.createTerm({ name: "고객번호", wordIds: [cust.id, no.id], domainId: noD.id });
    await s.glossary.createTerm({ name: "고객명", wordIds: [cust.id, nm.id], domainId: nmD.id });
    await s.glossary.createTerm({ name: "주문일자", wordIds: [ord.id, dt.id], domainId: dtD.id });
    await s.glossary.createTerm({ name: "판매금액", wordIds: [sale.id, amt.id], domainId: amtD.id });
  });
  afterAll(async () => {
    try {
      await s?.runner.idle();
      await s?.cleanup();
    } finally {
      await env?.dispose();
    }
  });

  it.skipIf(unavailable)("the adapter reports the types the checks rely on (PostgreSQL: no lengths)", async () => {
    const objects = (await request(s, "GET", `/connections/${cid}/objects?limit=1000`, { cookie: root })).body.objects as Array<{ id: string; name: string }>;
    const types = new Map<string, string>();
    for (const object of objects) {
      const columns = (await request(s, "GET", `/connections/${cid}/objects/${enc(object.id)}/columns`, { cookie: root })).body.columns as Array<{ name: string; dataType: string }>;
      for (const column of columns) types.set(`${object.name}.${column.name}`, column.dataType);
    }
    for (const [name, type] of Object.entries(env.types)) {
      expect(types.get(name), name).toBe(type);
    }
  });

  it.skipIf(unavailable)("finds exactly the deliberate violations; the database decides whether a wrong length is visible", async () => {
    const res = await request(s, "GET", `/connections/${cid}/naming`, { cookie: root });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(violations(res)).toEqual(env.expected);
    expect(res.body.summary).toMatchObject({ columns: 6, errors: env.expected.length, warnings: 0, excepted: 0 });
    const byColumn = Object.fromEntries((res.body as NamingViolationsResponse).violations.map((v) => [`${v.objectName}.${v.columnName}`, v]));
    expect(byColumn["customer.cus_nm"]).toMatchObject({ suggestion: "CUST", message: '"CUS"는 비표준 단어입니다 → "CUST"(고객)' });
    expect(byColumn["orders.ord_dt"].suggestion).toBe("일자D = date");
    const ordersCust = byColumn["orders.cust_no"];
    expect(ordersCust.suggestion).toBe("번호V20 = varchar(20)");
    expect(ordersCust.message.includes("비교하지 못")).toBe(env.noteOnOrdersCustNo);
    expect(byColumn["customer.cust_no"].message).toContain("varchar(10)");
    expect(byColumn["customer.cust_no"].message).not.toContain("비교하지 못");
    if (env.adapterId === "mariadb") {
      expect(byColumn["orders.sale_amt"].suggestion).toBe("금액N15 = numeric(15,0)");
    } else {
      expect(byColumn["orders.sale_amt"]).toBeUndefined(); // numeric precision and scale are not collected: family only
    }
  });

  it.skipIf(unavailable)("an exception hides a violation and survives a recollection", async () => {
    const columnId = (await request(s, "GET", `/connections/${cid}/naming?rule=NON_STANDARD_WORD`, { cookie: root })).body.violations[0].columnId as string;
    const done = await request(s, "POST", `/connections/${cid}/naming/exceptions`, { cookie: root, body: { items: [{ columnId, rule: "NON_STANDARD_WORD", reason: "레거시 연동 컬럼" }] } });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(violations(await request(s, "GET", `/connections/${cid}/naming`, { cookie: root }))).not.toContain("customer.cus_nm:NON_STANDARD_WORD");
    const { detail } = await collectAndWait(s, root, cid, 2);
    expect(detail.status).toBe("succeeded");
    await s.runner.idle();
    const excepted = await request(s, "GET", `/connections/${cid}/naming?status=excepted`, { cookie: root });
    expect(violations(excepted)).toEqual(["customer.cus_nm:NON_STANDARD_WORD"]);
    expect(excepted.body.violations[0].exception).toMatchObject({ reason: "레거시 연동 컬럼", approvedBy: { displayName: expect.any(String) } });
  });

  it.skipIf(unavailable)("finds the columns of a term (lower-case names match the upper-case column name) and expands the search", async () => {
    const res = await request(s, "GET", `/connections/${cid}/naming/term-columns?term=${enc("고객번호")}`, { cookie: root });
    const body = res.body as TermColumnsResponse;
    expect(body.resolved).toEqual([{ kind: "term", name: "고객번호", physical: "CUST_NO" }]);
    expect(body.columns.map((c) => `${c.objectName}.${c.columnName}`)).toEqual(["customer.cust_no", "orders.cust_no"]);
    const search = await request(s, "GET", `/connections/${cid}/search?q=${enc("고객번호")}`, { cookie: root });
    expect(search.body.expandedFrom).toEqual({ query: "고객번호", physical: ["CUST_NO"] });
    expect(search.body.hits.map((h: { object: { name: string } }) => h.object.name).sort()).toEqual(["customer", "orders"]);
  });
});
