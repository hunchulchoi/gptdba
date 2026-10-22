import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeDatabaseAdapterContract } from "@gptdba/core/testing";
import { POSTGRES_OBJECT_SOURCE_SQL, PostgresAdapter, postgresIdentityArgumentTypesSql } from "../src/postgresAdapter";

/** Runs only when GPTDBA_TEST_DATABASE_URL points at a database where creating a throwaway schema is acceptable. */
const url = process.env.GPTDBA_TEST_DATABASE_URL;
const schema = `gptdba_test_${randomBytes(6).toString("hex")}`;

function parse(connectionUrl: string) {
  const parsed = new URL(connectionUrl);
  return {
    spec: {
      host: parsed.hostname,
      port: Number(parsed.port || 5432),
      database: decodeURIComponent(parsed.pathname.slice(1)),
      ...(parsed.searchParams.get("sslmode") === "require" ? { options: { ssl: true } } : {}),
    },
    credentials: { username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) },
  };
}

describe.skipIf(!url)("PostgreSQL adapter against a real database", () => {
  const { spec, credentials } = parse(url ?? "postgres://u:p@localhost/db");
  const admin = () => new Client({ host: spec.host, port: spec.port, database: spec.database, user: credentials.username, password: credentials.password, ...(spec.options ?? {}) });
  const adapter = () => new PostgresAdapter();

  beforeAll(async () => {
    const client = admin();
    await client.connect();
    try {
      await client.query(`create schema ${schema}`);
      await client.query(`create table ${schema}.parent (id integer primary key, name text)`);
      await client.query(`comment on table ${schema}.parent is 'Parent rows'`);
      await client.query(`create table ${schema}.child (id integer primary key, parent_id integer not null, constraint fk_parent foreign key (parent_id) references ${schema}.parent (id))`);
      await client.query(`create index child_parent_idx on ${schema}.child (parent_id)`);
      await client.query(`create view ${schema}.parent_names as select name from ${schema}.parent`);
      await client.query(`create sequence ${schema}.parent_seq`);
      await client.query(`create function ${schema}.touch() returns integer language sql as 'select 1'`);
      // GPTWEB-35: same-named FKs / triggers on two tables, overloaded function
      await client.query(`create table ${schema}.child2 (id integer primary key, pid integer not null, constraint fk_parent foreign key (pid) references ${schema}.parent (id))`);
      await client.query(`create function ${schema}.ov(a integer) returns text language sql as $$ select 'int-version' $$`);
      await client.query(`create function ${schema}.ov(a text, b integer) returns text language sql as $$ select 'text-version' $$`);
      await client.query(`create function ${schema}.trg_fn() returns trigger language plpgsql as $$ begin return new; end $$`);
      await client.query(`create trigger audit before insert on ${schema}.child for each row execute function ${schema}.trg_fn()`);
      await client.query(`create trigger audit before insert on ${schema}.child2 for each row execute function ${schema}.trg_fn()`);
      // GPTWEB-35 review: user types, quoted type names, OUT params
      await client.query(`create type ${schema}.mytype as (x integer)`);
      await client.query(`create function ${schema}.usetype(a ${schema}.mytype, b ${schema}.mytype[]) returns integer language sql as 'select 1'`);
      await client.query(`create domain ${schema}."a, b" as integer`);
      await client.query(`create domain ${schema}."a,b" as integer`);
      await client.query(`create function ${schema}.q(v ${schema}."a, b") returns text language sql as $$ select 'comma-space' $$`);
      await client.query(`create function ${schema}.q(v ${schema}."a,b") returns text language sql as $$ select 'comma' $$`);
      await client.query(`create procedure ${schema}.pout(a integer, out b integer) language plpgsql as $$ begin b := a; end $$`);
      await client.query(`insert into ${schema}.parent values (1, 'a'), (2, 'b'), (3, 'c')`);
    } finally {
      await client.end();
    }
  });

  afterAll(async () => {
    const client = admin();
    await client.connect();
    try {
      await client.query(`drop schema if exists ${schema} cascade`);
    } finally {
      await client.end();
    }
  });

  it("collects tables, view, function, sequence, keys and indexes from the throwaway schema", async () => {
    const metadata = await adapter().collect(spec, credentials);
    const ids = new Set(metadata.objects.map((object) => object.id));

    for (const id of [
      `table:${schema}.parent`,
      `table:${schema}.child`,
      `table:${schema}.parent_names`,
      `function:${schema}.touch()`,
      `sequence:${schema}.parent_seq`,
    ]) {
      expect(ids.has(id), id).toBe(true);
    }
    expect(metadata.objects.find((object) => object.id === `table:${schema}.parent_names`)?.kind).toBe("view");
    expect(metadata.objects.find((object) => object.id === `table:${schema}.parent`)).toMatchObject({ comment: "Parent rows" });
    expect(metadata.foreignKeys.filter((fk) => fk.sourceTableId === `table:${schema}.child`)).toEqual([
      expect.objectContaining({ targetTableId: `table:${schema}.parent` }),
    ]);
    expect(metadata.primaryKeys.filter((key) => key.tableId === `table:${schema}.parent`)).toHaveLength(1);
    expect(metadata.indexes.some((index) => index.name === "child_parent_idx")).toBe(true);
    expect(metadata.server?.version).toBeTruthy();
  });

  it("keeps same-named FKs, overloads and triggers apart and resolves each overload's source (GPTWEB-35)", async () => {
    const metadata = await adapter().collect(spec, credentials);

    const fks = metadata.foreignKeys.filter((fk) => fk.name === "fk_parent");
    expect(fks.map((fk) => fk.id).sort()).toEqual([`fk:${schema}.child.fk_parent`, `fk:${schema}.child2.fk_parent`]);
    expect(fks.find((fk) => fk.id.endsWith(".child.fk_parent"))?.sourceColumnIds).toEqual([`column:${schema}.child.parent_id`]);
    expect(fks.find((fk) => fk.id.endsWith(".child2.fk_parent"))?.sourceColumnIds).toEqual([`column:${schema}.child2.pid`]);
    expect(metadata.foreignKeys.every((fk) => fk.sourceColumnIds.length === fk.targetColumnIds.length)).toBe(true);

    const overloads = metadata.objects.filter((object) => object.name === "ov");
    expect(overloads.map((object) => object.id).sort()).toEqual([`function:${schema}.ov(integer)`, `function:${schema}.ov(text,integer)`]);
    const triggers = metadata.objects.filter((object) => object.kind === "trigger" && object.name === "audit");
    expect(triggers.map((object) => object.id).sort()).toEqual([`trigger:${schema}.child.audit`, `trigger:${schema}.child2.audit`]);
    expect(triggers.map((object) => (object as { tableId?: string }).tableId).sort()).toEqual([`table:${schema}.child`, `table:${schema}.child2`]);
    // every id unique
    const all = [...metadata.objects, ...metadata.foreignKeys].map((item) => item.id);
    expect(new Set(all).size).toBe(all.length);

    for (const [signature, marker] of [[["integer"], "int-version"], [["text", "integer"], "text-version"]] as const) {
      const overload = overloads.find((object) => JSON.stringify((object as { signature?: string[] }).signature) === JSON.stringify(signature));
      expect(overload, signature.join()).toBeDefined();
      const source = await adapter().getObjectSource(spec, credentials, {
        schemaName: schema,
        objectName: "ov",
        objectKind: "function",
        signature: (overload as { signature: string[] }).signature,
      });
      expect(source).toContain(marker);
    }
    await expect(
      adapter().getObjectSource(spec, credentials, { schemaName: schema, objectName: "ov", objectKind: "function" }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    // a non-overloaded routine still resolves without a signature
    await expect(
      adapter().getObjectSource(spec, credentials, { schemaName: schema, objectName: "touch", objectKind: "function" }),
    ).resolves.toContain("touch");
  });

  it("maps SQLSTATE 42501 to PERMISSION_DENIED for a superuser-only catalog (GPTWEB-36)", async (context) => {
    const probe = new Client({ connectionString: url });
    await probe.connect();
    const isSuperuser = (await probe.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper === true;
    await probe.end();
    context.skip(isSuperuser, "account is a superuser: pg_authid is readable");

    const error = await adapter()
      .previewData(spec, credentials, { schemaName: "pg_catalog", tableName: "pg_authid", limit: 1 })
      .then(() => undefined, (caught: unknown) => caught as Error & { code?: string; operation?: string; causeCode?: string });

    expect(error).toMatchObject({ code: "PERMISSION_DENIED", operation: "preview", causeCode: "42501" });
    const json = JSON.stringify(error);
    for (const text of [error!.message, json]) {
      expect(text).not.toContain(credentials.username);
      expect(text).not.toContain(credentials.password);
      expect(text).not.toContain(spec.host);
      expect(text.toLowerCase()).not.toContain("permission denied for");
    }
    console.info("GPTWEB-36 safe error JSON:", json);
  });

  it("builds canonical, search_path-independent, OUT-free signatures (GPTWEB-35 review)", async () => {
    const metadata = await adapter().collect(spec, credentials);
    const byName = (name: string) => metadata.objects.filter((object) => object.name === name);

    const usetype = byName("usetype")[0] as { id: string; signature: string[] };
    expect(usetype.signature).toEqual([`${schema}.mytype`, `${schema}.mytype[]`]);
    expect(usetype.id).toBe(`function:${schema}.usetype(~${schema}~2Emytype,~${schema}~2Emytype~5B~5D)`);

    const quoted = byName("q") as { id: string; signature: string[] }[];
    expect(new Set(quoted.map((object) => object.id)).size).toBe(2);
    for (const [typeName, marker] of [[`"a, b"`, "comma-space"], [`"a,b"`, "comma"]] as const) {
      const overload = quoted.find((object) => object.signature[0] === `${schema}.${typeName}`);
      expect(overload, typeName).toBeDefined();
      const source = await adapter().getObjectSource(spec, credentials, { schemaName: schema, objectName: "q", objectKind: "function", signature: overload?.signature ?? [] });
      expect(source).toContain(marker);
    }

    const pout = byName("pout")[0] as { id: string; signature: string[]; kind: string };
    expect(pout.kind).toBe("procedure");
    expect(pout.signature).toEqual(["integer"]);
    expect(pout.id).toBe(`procedure:${schema}.pout(integer)`);
    await expect(
      adapter().getObjectSource(spec, credentials, { schemaName: schema, objectName: "pout", objectKind: "procedure", signature: ["integer"] }),
    ).resolves.toContain("pout");
  });

  it("yields identical ids under different session search_path values", async () => {
    const withPath = (path: string) =>
      new PostgresAdapter({
        createClient: (config) => {
          const client = new Client(config);
          const connect = client.connect.bind(client);
          (client as unknown as { connect: () => Promise<unknown> }).connect = async () => {
            await connect();
            await client.query(`set search_path = ${path}`);
          };
          return client as never;
        },
      });
    const ids = async (path: string) => {
      const metadata = await withPath(path).collect(spec, credentials);
      return metadata.objects.filter((object) => object.id.includes(schema)).map((object) => object.id).sort();
    };
    const first = await ids("public");
    const second = await ids(`${schema}, public`);
    expect(second).toEqual(first);
    expect(first).toContain(`function:${schema}.usetype(~${schema}~2Emytype,~${schema}~2Emytype~5B~5D)`);
    const source = await withPath(`${schema}, public`).getObjectSource(spec, credentials, {
      schemaName: schema, objectName: "usetype", objectKind: "function", signature: [`${schema}.mytype`, `${schema}.mytype[]`],
    });
    expect(source).toContain("usetype");
  });

  it("derives the same identity arguments from PG13-shaped and PG14-shaped procedure catalogs", async () => {
    const client = admin();
    await client.connect();
    try {
      const fragment = postgresIdentityArgumentTypesSql("$1::oid[]", "$2::oid[]", '$3::"char"[]');
      const run = async (all: number[] | null, args: number[], modes: string[] | null) =>
        (await client.query(`select ${fragment} as types`, [all, args, modes])).rows[0].types;
      // procedure p(IN a integer, OUT b text): INT4=23, TEXT=25
      const pg13 = await run([23, 25], [23], ["i", "o"]); // proargtypes excludes OUT before PG14
      const pg14 = await run([23, 25], [23, 25], ["i", "o"]); // proargtypes includes OUT from PG14
      expect(pg13).toEqual(["integer"]);
      expect(pg14).toEqual(pg13);
      // no OUT/INOUT: proallargtypes and proargmodes are null, every proargtypes entry is IN
      expect(await run(null, [23, 25], null)).toEqual(["integer", "text"]);
      // INOUT and VARIADIC stay, TABLE ('t') and OUT drop
      expect(await run([23, 25, 1009, 25], [23, 25, 1009], ["b", "o", "v", "t"])).toEqual(["integer", "text[]"]);
    } finally {
      await client.end();
    }
  });

  it("returns source and a limited preview for the throwaway objects", async () => {
    const table = await adapter().getObjectSource(spec, credentials, { schemaName: schema, objectName: "parent", objectKind: "table" });
    expect(table).toContain("CREATE TABLE");
    const view = await adapter().getObjectSource(spec, credentials, { schemaName: schema, objectName: "parent_names", objectKind: "view" });
    expect(view).toContain("CREATE VIEW");
    const fn = await adapter().getObjectSource(spec, credentials, { schemaName: schema, objectName: "touch", objectKind: "function" });
    expect(fn).toContain("touch");

    const preview = await adapter().previewData(spec, credentials, { schemaName: schema, tableName: "parent", limit: 2 });
    expect(preview).toMatchObject({ columns: ["id", "name"], limit: 2, truncated: true });
    expect(preview.rows).toEqual([["1", "a"], ["2", "b"]]);
  });

  it("times out a slow query instead of hanging", async () => {
    const slow = new PostgresAdapter({
      createClient: (config) => {
        const client = new Client(config);
        const realQuery = client.query.bind(client) as (sql: string) => Promise<unknown>;
        // Every statement becomes a 5s sleep so the 300ms deadline must fire.
        (client as unknown as { query: unknown }).query = () => realQuery("select pg_sleep(5)");
        return client as never;
      },
    });

    await expect(slow.testConnection(spec, credentials, { timeoutMs: 300 })).rejects.toMatchObject({ code: "OPERATION_TIMEOUT" });
  });

  it("fails with ConnectionFailedError for a refused connection", async () => {
    await expect(adapter().getServerInfo({ ...spec, port: 1 }, credentials)).rejects.toMatchObject({ code: "CONNECTION_FAILED" });
  });
});

describe.skipIf(!url)("PostgreSQL adapter contract (real database)", () => {
  const { spec, credentials } = parse(url ?? "postgres://u:p@localhost/db");
  const contractSchema = `gptdba_test_${randomBytes(6).toString("hex")}`;
  const admin = () => new Client({ host: spec.host, port: spec.port, database: spec.database, user: credentials.username, password: credentials.password, ...(spec.options ?? {}) });

  beforeAll(async () => {
    const client = admin();
    await client.connect();
    try {
      await client.query(`create schema ${contractSchema}`);
      await client.query(`create table ${contractSchema}.t (id integer primary key, v text)`);
      await client.query(`insert into ${contractSchema}.t values (1, 'x'), (2, 'y')`);
    } finally {
      await client.end();
    }
  });
  afterAll(async () => {
    const client = admin();
    await client.connect();
    try {
      await client.query(`drop schema if exists ${contractSchema} cascade`);
    } finally {
      await client.end();
    }
  });

  describeDatabaseAdapterContract(
    "PostgreSQL (real)",
    (scenario) =>
      scenario === "unreachable"
        ? new PostgresAdapter({ createClient: (config) => new Client({ ...config, port: 1 }) as never })
        : new PostgresAdapter(),
    {
      spec,
      credentials,
      scenarios: { unreachable: true, hang: false },
      expectedObjectIds: [`table:${contractSchema}.t`],
      sourceRequest: { schemaName: contractSchema, objectName: "t", objectKind: "table" },
      previewRequest: { schemaName: contractSchema, tableName: "t", limit: 1 },
    },
  );
});

/** DDL reconstruction (GPTWEB-9): the generated source must be complete enough to recreate the object elsewhere. */
describe.skipIf(!url)("PostgreSQL DDL reconstruction against a real database", () => {
  const { spec, credentials } = parse(url ?? "postgres://u:p@localhost/db");
  const src = `gptdba_test_${randomBytes(6).toString("hex")}`;
  const dst = `gptdba_test_${randomBytes(6).toString("hex")}`;
  const admin = () => new Client({ host: spec.host, port: spec.port, database: spec.database, user: credentials.username, password: credentials.password, ...(spec.options ?? {}) });
  const ddl = (objectName: string, objectKind: "table" | "view" | "sequence") =>
    new PostgresAdapter().getObjectSource(spec, credentials, { schemaName: src, objectName, objectKind });

  beforeAll(async () => {
    const client = admin();
    await client.connect();
    try {
      await client.query(`create schema ${src}`);
      await client.query(`create schema ${dst}`);
      await client.query(`create table ${src}.parent (id integer primary key, name text)`);
      await client.query(`create table ${src}.full_tbl (
        id bigserial primary key,
        ident bigint generated always as identity (start with 100 increment by 5),
        ident_d integer generated by default as identity,
        parent_id integer not null references ${src}.parent (id) on delete cascade,
        email text not null unique,
        qty integer not null default 1 check (qty > 0),
        created_at timestamptz not null default now(),
        total integer generated always as (qty * 2) stored,
        "Mixed Case" text collate "C",
        constraint uq_pair unique (parent_id, qty)
      )`);
      await client.query(`create index full_tbl_created_idx on ${src}.full_tbl (created_at desc) where qty > 1`);
      await client.query(`comment on table ${src}.full_tbl is 'It''s a table'`);
      await client.query(`comment on column ${src}.full_tbl.email is 'login email'`);
      await client.query(`create table ${src}.part_tbl (id integer not null, day date not null, primary key (id, day)) partition by range (day)`);
      await client.query(`create table ${src}.part_tbl_2024 partition of ${src}.part_tbl for values from ('2024-01-01') to ('2025-01-01')`);
      await client.query(`create unlogged table ${src}.unlogged_tbl (a integer)`);
      await client.query(`create sequence ${src}.opt_seq as smallint increment by 3 minvalue 10 maxvalue 1000 start with 20 cache 5 cycle`);
      await client.query(`comment on sequence ${src}.opt_seq is 'opts'`);
      await client.query(`create table ${src}.owner_tbl (id integer)`);
      await client.query(`create sequence ${src}.owned_seq owned by ${src}.owner_tbl.id`);
      await client.query(`create view ${src}.v1 as select id from ${src}.parent`);
      await client.query(`create materialized view ${src}.mv1 as select id from ${src}.parent`);
      await client.query(`create index mv1_idx on ${src}.mv1 (id)`);
      // inheritance with a generated column, partition-local overrides, identity with a custom sequence name
      await client.query(`create table ${src}.inh_parent (id integer not null, g integer generated always as (id * 2) stored, d integer default 5)`);
      await client.query(`create table ${src}.inh_child (extra text not null default 'e') inherits (${src}.inh_parent)`);
      await client.query(`create table ${src}.p2 (id integer not null, day date not null, note text) partition by range (day)`);
      await client.query(`create table ${src}.p2_a partition of ${src}.p2 for values from ('2024-01-01') to ('2025-01-01')`);
      await client.query(`alter table ${src}.p2_a alter column note set default 'x'`);
      await client.query(`alter table ${src}.p2_a alter column note set not null`);
      await client.query(`alter table ${src}.p2_a add constraint p2_a_id_chk check (id > 0)`);
      await client.query(`alter table ${src}.p2_a add constraint p2_a_uq unique (id, day)`);
      await client.query(`alter table ${src}.p2_a add constraint p2_a_fk foreign key (id) references ${src}.parent (id)`);
      await client.query(`create index p2_a_note_idx on ${src}.p2_a (note)`);
      await client.query(`create index p2_idx on ${src}.p2 (day)`);
      await client.query(`create table ${src}.ident_tbl (id integer generated always as identity (sequence name ${src}.custom_ident_seq start with 7), other integer default nextval('${src}.custom_ident_seq'))`);
    } finally {
      await client.end();
    }
  });

  afterAll(async () => {
    const client = admin();
    await client.connect();
    try {
      await client.query(`drop schema if exists ${src} cascade`);
      await client.query(`drop schema if exists ${dst} cascade`);
    } finally {
      await client.end();
    }
  });

  it("includes defaults, identity, generated columns, constraints, extra indexes and comments", async () => {
    const text = await ddl("full_tbl", "table");
    for (const piece of [
      "CREATE SEQUENCE", "full_tbl_id_seq", "DEFAULT nextval(", "DEFAULT now()", "DEFAULT 1",
      "GENERATED ALWAYS AS IDENTITY (SEQUENCE NAME", "INCREMENT BY 5", "START WITH 100", "GENERATED BY DEFAULT AS IDENTITY",
      "GENERATED ALWAYS AS (", "STORED", 'COLLATE pg_catalog."C"', '"Mixed Case"',
      "PRIMARY KEY (id)", "UNIQUE (email)", "CHECK (qty > 0)", "CONSTRAINT uq_pair UNIQUE (parent_id, qty)",
      `ADD CONSTRAINT full_tbl_parent_id_fkey FOREIGN KEY (parent_id) REFERENCES ${src}.parent(id) ON DELETE CASCADE`,
      `CREATE INDEX full_tbl_created_idx ON ${src}.full_tbl`, "WHERE (qty > 1)",
      "OWNED BY", `COMMENT ON TABLE ${src}.full_tbl IS 'It''s a table'`, `COMMENT ON COLUMN ${src}.full_tbl.email IS 'login email'`,
    ]) {
      expect(text, piece).toContain(piece);
    }
    // constraint-backed indexes are not repeated as CREATE INDEX
    expect(text).not.toContain("full_tbl_pkey ON");
    expect(text).not.toContain("full_tbl_email_key ON");
  });

  it("describes partitioned tables, partitions and unlogged tables", async () => {
    const parent = await ddl("part_tbl", "table");
    expect(parent).toContain("PARTITION BY RANGE (day)");
    expect(parent).toContain("PRIMARY KEY (id, day)");
    const child = await ddl("part_tbl_2024", "table");
    expect(child).toContain(`PARTITION OF ${src}.part_tbl FOR VALUES FROM ('2024-01-01') TO ('2025-01-01')`);
    expect(await ddl("unlogged_tbl", "table")).toContain("CREATE UNLOGGED TABLE");
  });

  it("keeps inherited columns out of INHERITS children and names identity sequences", async () => {
    const child = await ddl("inh_child", "table");
    expect(child).toContain("INHERITS (");
    expect(child).not.toContain("GENERATED ALWAYS AS (");
    expect(child).not.toContain("  id integer");
    expect(await ddl("ident_tbl", "table")).toContain(`SEQUENCE NAME ${src}.custom_ident_seq`);
    const part = await ddl("p2_a", "table");
    for (const piece of ["SET DEFAULT 'x'", "SET NOT NULL", "p2_a_id_chk CHECK (id > 0)", "p2_a_uq UNIQUE (id, day)", "p2_a_fk FOREIGN KEY (id)", "CREATE INDEX p2_a_note_idx"]) {
      expect(part, piece).toContain(piece);
    }
    expect(part).not.toContain("p2_idx");
  });

  it("renders foreign partitions as CREATE FOREIGN TABLE ... PARTITION OF ... SERVER", () => {
    expect(POSTGRES_OBJECT_SOURCE_SQL).toContain("CREATE %s%s %I.%I PARTITION OF");
    expect(POSTGRES_OBJECT_SOURCE_SQL).toMatch(/PARTITION OF[\s\S]*'FOREIGN TABLE'[\s\S]*pg_foreign_server/);
  });

  it("spells out every sequence option and ownership", async () => {
    const seq = await ddl("opt_seq", "sequence");
    expect(seq).toContain(`CREATE SEQUENCE ${src}.opt_seq AS smallint INCREMENT BY 3 MINVALUE 10 MAXVALUE 1000 START WITH 20 CACHE 5 CYCLE;`);
    expect(seq).toContain(`COMMENT ON SEQUENCE ${src}.opt_seq IS 'opts'`);
    expect(await ddl("owned_seq", "sequence")).toContain(`ALTER SEQUENCE ${src}.owned_seq OWNED BY ${src}.owner_tbl.id;`);
    expect(await ddl("owned_seq", "sequence")).toContain("AS bigint INCREMENT BY 1");
  });

  it("renders views and materialized views as their own kinds", async () => {
    const view = await ddl("v1", "view");
    expect(view).toMatch(/^CREATE VIEW \S+\.v1 AS\n/);
    expect(view).not.toContain(";;");
    const mv = await ddl("mv1", "view");
    expect(mv).toContain("CREATE MATERIALIZED VIEW");
    expect(mv).toContain("WITH DATA;");
    expect(mv).toContain("CREATE INDEX mv1_idx ON");
  });

  it("recreates an equivalent catalog shape in a fresh schema", async () => {
    const client = admin();
    await client.connect();
    try {
      // parent first (FK target), partition parent before child, then the rest; sequences/views are covered above
      for (const name of ["parent", "full_tbl", "part_tbl", "part_tbl_2024", "unlogged_tbl", "owner_tbl", "inh_parent", "inh_child", "p2", "p2_a", "ident_tbl"]) {
        const text = (await ddl(name, "table")).split(src).join(dst);
        await client.query(text);
      }
      for (const name of ["opt_seq"]) {
        await client.query((await ddl(name, "sequence")).split(src).join(dst));
      }
      await client.query((await ddl("v1", "view")).split(src).join(dst));
      await client.query((await ddl("mv1", "view")).split(src).join(dst));

      const shape = async (schemaName: string) => {
        const norm = (v: unknown) => JSON.stringify(v).split(schemaName).join("S");
        const cols = await client.query(
          `select c.relname, c.relkind, c.relpersistence, a.attname, format_type(a.atttypid, a.atttypmod) as type, a.attnotnull, a.attidentity,
                  pg_get_expr(d.adbin, d.adrelid) as def, col_description(c.oid, a.attnum) as cmt
           from pg_class c join pg_namespace n on n.oid = c.relnamespace
           join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
           left join pg_attrdef d on d.adrelid = c.oid and d.adnum = a.attnum
           where n.nspname = $1 and c.relkind in ('r','p','v','m') order by c.relname, a.attnum`, [schemaName]);
        const cons = await client.query(
          `select c.relname, con.conname, con.contype, pg_get_constraintdef(con.oid) as def
           from pg_constraint con join pg_class c on c.oid = con.conrelid join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = $1 and con.contype <> 'n' order by 1, 2`, [schemaName]);
        const idx = await client.query(
          `select tablename, indexname, indexdef from pg_indexes where schemaname = $1 order by 1, 2`, [schemaName]);
        const seqs = await client.query(
          `select sequencename, data_type::text, start_value, min_value, max_value, increment_by, cycle, cache_size
           from pg_sequences where schemaname = $1 order by 1`, [schemaName]);
        const parts = await client.query(
          `select c.relname, pg_get_expr(c.relpartbound, c.oid) as bound, pg_get_partkeydef(c.oid) as key
           from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and (c.relispartition or c.relkind = 'p') order by 1`, [schemaName]);
        const tcmt = await client.query(
          `select c.relname, obj_description(c.oid, 'pg_class') as cmt from pg_class c join pg_namespace n on n.oid = c.relnamespace
           where n.nspname = $1 and obj_description(c.oid, 'pg_class') is not null order by 1`, [schemaName]);
        const inh = await client.query(
          `select c.relname, p.relname as parent from pg_inherits i join pg_class c on c.oid = i.inhrelid join pg_class p on p.oid = i.inhparent
           join pg_namespace n on n.oid = c.relnamespace where n.nspname = $1 and c.relkind in ('r','p') order by 1, 2`, [schemaName]);
        return norm({ inh: inh.rows, cols: cols.rows, cons: cons.rows, idx: idx.rows, seqs: seqs.rows, parts: parts.rows, tcmt: tcmt.rows });
      };
      const original = await shape(src);
      const recreated = await shape(dst);
      expect(recreated).toBe(original);
      expect(original).toContain("full_tbl_created_idx");
      expect(original).toContain("opt_seq");
    } finally {
      await client.end();
    }
  }, 30_000); // several catalog round trips to the remote stage DB; 5s default is too tight under full-suite load
});

