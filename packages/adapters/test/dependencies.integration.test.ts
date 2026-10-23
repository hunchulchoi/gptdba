import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { createConnection } from "mariadb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ObjectDependencyMetadata } from "@gptdba/core";
import { assertCollectedMetadata } from "@gptdba/core/testing";
import { MariadbAdapter } from "../src/mariadbAdapter";
import { PostgresAdapter } from "../src/postgresAdapter";

/**
 * Real-server checks for GPTWEB-25. Each fixture lives in a throwaway `gptdba_test_<rand>` schema/database that is always
 * dropped in afterAll; the rest of the server is only read. Skipped without the matching URL.
 */
const pgUrl = process.env.GPTDBA_TEST_DATABASE_URL ?? process.env.GPTDBA_TEST_POSTGRE_URL;
const mariadbUrl = process.env.GPTDBA_TEST_MARIADB_ADMIN_URL ?? process.env.GPTDBA_TEST_MARIADB_URL;

const summarize = (edges: ObjectDependencyMetadata[], prefix: string) =>
  edges.filter((edge) => edge.sourceObjectId.includes(prefix)).map((edge) => `${edge.sourceObjectId} -> ${edge.targetObjectId} [${edge.origin}]`).sort();

describe.skipIf(!pgUrl)("PostgreSQL dependencies against a real server", () => {
  const schema = `gptdba_test_${randomBytes(6).toString("hex")}`;
  const parsed = new URL(pgUrl ?? "postgres://u:p@localhost/db");
  const spec = {
    host: parsed.hostname,
    port: Number(parsed.port || 5432),
    database: decodeURIComponent(parsed.pathname.slice(1)),
    ...(parsed.searchParams.get("sslmode") === "require" ? { options: { ssl: true } } : {}),
  };
  const credentials = { username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) };
  const client = () => new Client({ host: spec.host, port: spec.port, database: spec.database, user: credentials.username, password: credentials.password, ...(spec.options ?? {}) });
  let sqlBodies = false;
  let ready = false;

  beforeAll(async () => {
    const admin = client();
    await admin.connect();
    try {
      const { rows } = await admin.query<{ n: number }>("select current_setting('server_version_num')::int as n");
      sqlBodies = rows[0].n >= 140000;
      await admin.query(`create schema ${schema}`);
      ready = true;
      const run = (sql: string) => admin.query(sql);
      await run(`create table ${schema}.customers (id integer primary key)`);
      await run(`create sequence ${schema}.order_seq`);
      await run(`create table ${schema}.orders (
        id integer primary key default nextval('${schema}.order_seq'),
        customer_id integer references ${schema}.customers (id),
        ticket integer generated always as identity,
        legacy serial)`);
      await run(`create view ${schema}.v_orders as select o.id, c.id as cid from ${schema}.orders o join ${schema}.customers c on c.id = o.customer_id`);
      await run(`create view ${schema}.v_big as select * from ${schema}.v_orders where id > 1`);
      await run(`create function ${schema}.trg_fn() returns trigger language plpgsql as $$ begin return new; end $$`);
      await run(`create trigger orders_audit before insert on ${schema}.orders for each row execute function ${schema}.trg_fn()`);
      await run(`create function ${schema}.read_customers() returns bigint language plpgsql as $$
        begin
          -- not a reference: orders_old
          return (select count(*) from customers c, orders o where o.id = 'orders_text'::text::int);
        end $$`);
      await run(`create function ${schema}.commented() returns integer language plpgsql as $$ begin /* customers orders */ return 1; end $$`);
      await run(`create procedure ${schema}.do_it() language plpgsql as $$ begin perform read_customers(); end $$`);
      if (sqlBodies) {
        await run(`create function ${schema}.order_count() returns bigint language sql begin atomic select count(*) from ${schema}.orders; end`);
      }
    } finally {
      await admin.end();
    }
  });

  afterAll(async () => {
    if (!ready) return;
    const admin = client();
    await admin.connect();
    try {
      await admin.query(`drop schema if exists ${schema} cascade`);
    } finally {
      await admin.end();
    }
  });

  it("collects exactly the catalog and parsed edges of the fixture", async () => {
    const adapter = new PostgresAdapter();
    const metadata = await adapter.collect(spec, credentials);
    assertCollectedMetadata(adapter, metadata);

    const s = schema;
    const expected = [
      `table:${s}.orders -> sequence:${s}.order_seq [catalog]`,
      // identity sequence (orders_ticket_seq) is not a collected object (information_schema.sequences omits it), so its edge is dropped
      `table:${s}.orders -> sequence:${s}.orders_legacy_seq [catalog]`,
      `table:${s}.v_orders -> table:${s}.orders [catalog]`,
      `table:${s}.v_orders -> table:${s}.customers [catalog]`,
      `table:${s}.v_big -> table:${s}.v_orders [catalog]`,
      `trigger:${s}.orders.orders_audit -> table:${s}.orders [catalog]`,
      `trigger:${s}.orders.orders_audit -> function:${s}.trg_fn() [catalog]`,
      `function:${s}.read_customers() -> table:${s}.customers [parsed]`,
      `function:${s}.read_customers() -> table:${s}.orders [parsed]`,
      `procedure:${s}.do_it() -> function:${s}.read_customers() [parsed]`,
      ...(sqlBodies ? [`function:${s}.order_count() -> table:${s}.orders [catalog]`] : []),
    ].sort();

    expect(summarize(metadata.dependencies!, `:${s}.`)).toEqual(expected);
    // the schema's own edges never leak into or out of other schemas
    expect(metadata.dependencies!.filter((edge) => edge.targetObjectId.includes(`${s}.`) !== edge.sourceObjectId.includes(`${s}.`))).toEqual([]);
  });
});

describe.skipIf(!mariadbUrl)("MariaDB dependencies against a real server", () => {
  const db = `gptdba_test_${randomBytes(6).toString("hex")}`;
  const parsed = new URL(mariadbUrl ?? "mariadb://u:p@localhost/db");
  const spec = { host: parsed.hostname, port: Number(parsed.port || 3306), database: decodeURIComponent(parsed.pathname.slice(1)) };
  const credentials = { username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) };
  const connect = () => createConnection({ host: spec.host, port: spec.port, user: credentials.username, password: credentials.password });
  let created = false;
  let seeded = false;

  beforeAll(async () => {
    const connection = await connect();
    try {
      try {
        await connection.query(`create database \`${db}\``);
      } catch (error) {
        if ([1044, 1227].includes((error as { errno?: number }).errno ?? 0)) return; // no CREATE privilege: tests below skip themselves
        throw error;
      }
      created = true;
      const run = (sql: string) => connection.query(sql);
      await run(`create table \`${db}\`.customers (id int primary key)`);
      await run(`create table \`${db}\`.orders (id int primary key, customer_id int, foreign key (customer_id) references \`${db}\`.customers (id))`);
      await run(`create view \`${db}\`.v_orders as select o.id, c.id as cid from \`${db}\`.orders o join \`${db}\`.customers c on c.id = o.customer_id`);
      await run(`create view \`${db}\`.v_big as select * from \`${db}\`.v_orders where id > 1`);
      await run(`create trigger \`${db}\`.orders_bi before insert on \`${db}\`.orders for each row set new.customer_id = new.customer_id`);
      await run(`create function \`${db}\`.cust_count() returns int deterministic reads sql data return (select count(*) from \`${db}\`.customers)`);
      await run(`create procedure \`${db}\`.refresh() begin /* customers */ select count(*) from orders; select cust_count(); end`);
      seeded = true;
    } finally {
      await connection.end();
    }
  });

  afterAll(async () => {
    if (!created) return;
    const connection = await connect();
    try {
      await connection.query(`drop database if exists \`${db}\``);
    } finally {
      await connection.end();
    }
  });

  it("collects the trigger by catalog and views and routines by parsing", async ({ skip }) => {
    if (!seeded) skip();
    const adapter = new MariadbAdapter();
    const metadata = await adapter.collect(spec, credentials);
    assertCollectedMetadata(adapter, metadata);

    expect(summarize(metadata.dependencies!, `:${db}.`)).toEqual(
      [
        `table:${db}.v_orders -> table:${db}.orders [parsed]`,
        `table:${db}.v_orders -> table:${db}.customers [parsed]`,
        `table:${db}.v_big -> table:${db}.v_orders [parsed]`,
        `trigger:${db}.orders_bi -> table:${db}.orders [catalog]`,
        `function:${db}.cust_count -> table:${db}.customers [parsed]`,
        `procedure:${db}.refresh -> table:${db}.orders [parsed]`,
        `procedure:${db}.refresh -> function:${db}.cust_count [parsed]`,
      ].sort(),
    );
  });
});
