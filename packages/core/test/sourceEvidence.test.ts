import { describe, expect, it } from "vitest";
import {
  DEFAULT_EVIDENCE_LIMITS,
  EVIDENCE_EXTRACTOR_VERSION,
  ReferenceCandidate,
  ReferenceDialect,
  SourceEvidenceDto,
  createReferenceScanner,
  evidenceWithoutSource,
  extractSourceEvidence,
  redactSourceText,
} from "../src";

const c = (schemaName: string, name: string, kind: ReferenceCandidate["kind"], id = `${kind}:${schemaName}.${name}`): ReferenceCandidate => ({ id, schemaName, name, kind });

const PG = [c("public", "orders", "table"), c("public", "customers", "table"), c("public", "audit_log", "table"), c("public", "v_orders", "view"), c("public", "fn_total", "function", "function:public.fn_total()")];
const ORA = [c("APP", "ORDERS", "table"), c("APP", "CUSTOMERS", "table"), c("APP", "LOG_T", "table"), c("APP", "HELPER", "procedure", "procedure:APP.HELPER()")];
const MARIA = [c("shop", "orders", "table"), c("shop", "customers", "table"), c("shop", "log_t", "table"), c("shop", "p_other", "procedure", "procedure:shop.p_other()")];

const OBJ = { id: "function:public.fn_pg()", schemaName: "public", name: "fn_pg", kind: "function" as const };

function run(
  source: string | undefined,
  options: { dialect?: ReferenceDialect; candidates?: ReferenceCandidate[]; catalog?: string[]; object?: typeof OBJ; limits?: Parameters<typeof extractSourceEvidence>[0]["limits"] } = {},
): SourceEvidenceDto {
  const dialect = options.dialect ?? "postgres";
  const candidates = options.candidates ?? (dialect === "postgres" ? PG : dialect === "oracle" ? ORA : MARIA);
  return extractSourceEvidence({
    object: options.object ?? OBJ,
    dialect,
    ...(source === undefined ? {} : { source }),
    catalogReferences: options.catalog ?? [],
    scanner: createReferenceScanner(candidates, dialect),
    ...(options.limits ? { limits: options.limits } : {}),
  });
}

const PG_FUNCTION = `CREATE OR REPLACE FUNCTION public.fn_pg(p_id int) RETURNS void AS $$
DECLARE
  v_email text := 'kim@example.com';
BEGIN
  -- contact 홍길동 010-1234-5678 for questions
  INSERT INTO audit_log (msg) VALUES ('start');
  UPDATE orders SET status = 'x' WHERE id = p_id;
  SELECT count(*) INTO v_n FROM customers c JOIN public.orders o ON o.cid = c.id;
  EXECUTE format('delete from %I where id = $1', 'orders') USING p_id;
END;
$$ LANGUAGE plpgsql;`;

describe("redactSourceText", () => {
  it("replaces string literal contents but keeps quoted identifiers", () => {
    const out = redactSourceText(`select 'abc', 'it''s', "Mixed 'Case'" from t`, "postgres");
    expect(out.text).toBe(`select '?', '?', "Mixed 'Case'" from t`);
    expect(out.redactions).toBe(2);
  });

  it("treats double quotes as strings and backslash escapes for MariaDB, backticks stay identifiers", () => {
    const out = redactSourceText("select \"a\\\"b\", 'c\\'d', `col 'x'` from t", "mariadb");
    expect(out.text).toBe("select '?', '?', `col 'x'` from t");
  });

  it("replaces PostgreSQL dollar-quoted and E'' strings", () => {
    const out = redactSourceText("select $$ secret body $$, $t$ x $t$, E'a\\'b' ", "postgres");
    expect(out.text).toBe("select '?', '?', '?' ");
  });

  it("closes an unterminated literal (a snippet cut inside a string)", () => {
    expect(redactSourceText("select 'abc def", "oracle").text).toBe("select '?'");
  });

  it("removes IDENTIFIED BY values in every form", () => {
    expect(redactSourceText("CREATE USER u IDENTIFIED BY \"s3cret!\"", "oracle").text).toBe("CREATE USER u IDENTIFIED BY ***");
    expect(redactSourceText("create user u identified by hunter2;", "oracle").text).toBe("create user u identified by ***;");
    expect(redactSourceText("CREATE USER u IDENTIFIED BY PASSWORD '*ABC'", "mariadb").text).toBe("CREATE USER u IDENTIFIED BY ***");
    expect(redactSourceText("CREATE ROLE r PASSWORD 'abc'", "postgres").text).toBe("CREATE ROLE r PASSWORD ***");
  });

  it("removes values assigned to secret-looking names", () => {
    expect(redactSourceText("password := 'x';", "oracle").text).toBe("password := ***;");
    expect(redactSourceText("v_api_key = 'abc123', other = 'y'", "postgres").text).toBe("v_api_key = ***, other = '?'");
    expect(redactSourceText(`SET @token = "t0k"`, "mariadb").text).toContain("***");
    expect(redactSourceText("pwd => 'x'", "oracle").text).toBe("pwd => ***");
  });

  it("does not hide ordinary comparisons between identifiers in code", () => {
    expect(redactSourceText("where a.token = b.token", "postgres").text).toBe("where a.token = b.token");
  });

  it("removes Oracle q-quoted literals with any delimiter", () => {
    for (const src of ["select q'!secret'LEAK!' from dual", "select q'#a'LEAK#' from dual", "select Q'|x LEAK|' from dual", "select q'[x'LEAK]' from dual"]) {
      const out = redactSourceText(src, "oracle");
      expect(out.text).not.toContain("LEAK");
      expect(out.text).toContain("'?'");
    }
  });

  it("removes numeric values assigned to secret-like names in code; unquoted names are identifiers", () => {
    const out = redactSourceText("SELECT v_pwd := 482913, api_key = 7f3a FROM t WHERE password = p_password", "postgres");
    expect(out.text).not.toContain("482913");
    expect(out.text).not.toContain("7f3a");
    expect(out.text).toContain("password = p_password");
  });

  it("removes personal data patterns", () => {
    const text = "mail a.b+c@corp.example.co.kr, 주민 900101-1234567 / 9001011234567, 전화 010-1234-5678 01012345678, 카드 1234-5678-9012-3456 1234567890123456, 계좌 123456789012";
    const out = redactSourceText(text, "oracle", { comment: true });
    expect(out.text).toBe("mail ***, 주민 *** / ***, 전화 *** ***, 카드 *** ***, 계좌 ***");
    expect(out.redactions).toBe(8);
  });

  it("keeps short numbers and 8-digit values", () => {
    expect(redactSourceText("limit 100 offset 20 version 12345678", "postgres").text).toBe("limit 100 offset 20 version 12345678");
  });

  it("in comments keeps apostrophes and removes bare secret values", () => {
    expect(redactSourceText("don't call this; password=hunter2 is old", "postgres", { comment: true }).text).toBe("don't call this; password=*** is old");
  });

  it("is deterministic and idempotent", () => {
    const text = "x := 'a@b.co'; password := 'p'; call 010-1111-2222";
    const once = redactSourceText(text, "oracle");
    expect(redactSourceText(text, "oracle")).toEqual(once);
    expect(redactSourceText(once.text, "oracle").text).toBe(once.text);
  });
});

describe("extractSourceEvidence: PostgreSQL function", () => {
  const evidence = run(PG_FUNCTION, { catalog: [] });

  it("is a complete single unit that spans the source lines", () => {
    expect(evidence.status).toBe("complete");
    expect(evidence.extractorVersion).toBe(EVIDENCE_EXTRACTOR_VERSION);
    expect(evidence.objectId).toBe(OBJ.id);
    expect(evidence.units).toHaveLength(1);
    expect(evidence.units[0]).toMatchObject({ name: "fn_pg", startLine: 1, endLine: 11 });
  });

  it("records statements with their lines, redacted snippets and the objects they mention", () => {
    const statements = evidence.units[0]!.statements;
    expect(statements.map((s) => [s.kind, s.line])).toEqual([
      ["insert", 6],
      ["update", 7],
      ["select", 8],
    ]);
    expect(statements[0]).toMatchObject({ snippet: "INSERT INTO audit_log (msg) VALUES ('?')", objectIds: ["table:public.audit_log"] });
    expect(statements[1]!.snippet).toBe("UPDATE orders SET status = '?' WHERE id = p_id");
    expect(statements[2]!.objectIds).toEqual(["table:public.customers", "table:public.orders"]);
  });

  it("estimates references found in the text, with the lines where they appear, and ignores dynamic SQL strings", () => {
    const byId = Object.fromEntries(evidence.references.map((r) => [r.objectId, r]));
    expect(Object.keys(byId)).toEqual(["table:public.audit_log", "table:public.orders", "table:public.customers"]);
    expect(byId["table:public.orders"]).toEqual({ objectId: "table:public.orders", origin: "parsed", estimated: true, lines: [7, 8] });
    expect(byId["table:public.audit_log"]!.lines).toEqual([6]);
  });

  it("flags the dynamic SQL line instead of counting names inside the string", () => {
    expect(evidence.units[0]!.dynamicSqlLines).toEqual([9]);
    expect(evidence.references.find((r) => r.objectId === "table:public.orders")!.lines).not.toContain(9);
  });

  it("redacts comments and never stores the raw source", () => {
    expect(evidence.units[0]!.comments).toEqual([{ line: 5, text: "contact 홍길동 *** for questions" }]);
    const json = JSON.stringify(evidence);
    expect(json).not.toContain("kim@example.com");
    expect(json).not.toContain("010-1234-5678");
    expect(json).not.toContain("'start'");
    expect(evidence.redactions).toBe(3);
  });

  it("is deterministic", () => {
    expect(JSON.stringify(run(PG_FUNCTION))).toBe(JSON.stringify(evidence));
  });
});

describe("extractSourceEvidence: catalog and parsed references", () => {
  const view = { id: "view:public.v_x", schemaName: "public", name: "v_x", kind: "view" as const };
  const source = "CREATE VIEW v_x AS\n SELECT o.id, c.name\n FROM orders o\n JOIN customers c ON c.id = o.cid\n WHERE o.id IN (SELECT id FROM audit_log);";

  it("puts catalog references first as certain and merges the lines found in the text", () => {
    const evidence = run(source, { object: view, catalog: ["table:public.orders", "table:public.customers", "table:public.gone"] });
    expect(evidence.references).toEqual([
      { objectId: "table:public.orders", origin: "catalog", estimated: false, lines: [3] },
      { objectId: "table:public.customers", origin: "catalog", estimated: false, lines: [4] },
      { objectId: "table:public.gone", origin: "catalog", estimated: false, lines: [] },
      { objectId: "table:public.audit_log", origin: "parsed", estimated: true, lines: [5] },
    ]);
    expect(evidence.units[0]!.references.map((r) => [r.objectId, r.origin])).toEqual([
      ["table:public.orders", "catalog"],
      ["table:public.customers", "catalog"],
      ["table:public.audit_log", "parsed"],
    ]);
  });

  it("keeps the view's SELECT as one statement that mentions all its tables", () => {
    const evidence = run(source, { object: view });
    expect(evidence.units[0]!.statements).toHaveLength(1);
    expect(evidence.units[0]!.statements[0]).toMatchObject({ kind: "select", line: 2 });
    expect(evidence.units[0]!.statements[0]!.objectIds).toEqual(["table:public.orders", "table:public.customers", "table:public.audit_log"]);
  });

  it("limits recorded lines to five distinct ones", () => {
    const text = Array.from({ length: 8 }, () => "select 1 from orders;").join("\n");
    const evidence = run(text);
    expect(evidence.references[0]!.lines).toEqual([1, 2, 3, 4, 5]);
  });

  it("never reports the object itself", () => {
    const evidence = run("select * from fn_total() ; select * from orders", { object: { id: "function:public.fn_total()", schemaName: "public", name: "fn_total", kind: "function" } });
    expect(evidence.references.map((r) => r.objectId)).toEqual(["table:public.orders"]);
  });
});

describe("extractSourceEvidence: statements and dynamic SQL", () => {
  it("does not treat FOR UPDATE, ON DELETE, trigger events or EXECUTE FUNCTION as statements or dynamic SQL", () => {
    const text = `CREATE TRIGGER trg BEFORE INSERT OR UPDATE OR DELETE ON orders FOR EACH ROW EXECUTE FUNCTION fn_total();
CREATE TABLE t (a int REFERENCES customers(id) ON DELETE CASCADE ON UPDATE CASCADE);
SELECT * FROM orders FOR UPDATE;`;
    const evidence = run(text);
    expect(evidence.units[0]!.statements.map((s) => s.kind)).toEqual(["select"]);
    expect(evidence.units[0]!.dynamicSqlLines).toEqual([]);
  });

  it("flags EXECUTE IMMEDIATE for Oracle and PREPARE / EXECUTE for MariaDB", () => {
    const ora = run(`BEGIN\n  EXECUTE IMMEDIATE 'delete from orders';\n  EXECUTE IMMEDIATE v_sql;\nEND;`, { dialect: "oracle", object: { id: "procedure:APP.P()", schemaName: "APP", name: "P", kind: "procedure" } });
    expect(ora.units[0]!.dynamicSqlLines).toEqual([2, 3]);
    expect(ora.references).toEqual([]);
    const maria = run("BEGIN\n  SET @s = 'select * from orders';\n  PREPARE st FROM @s;\n  EXECUTE st;\n  CALL p_other();\nEND", { dialect: "mariadb", object: { id: "procedure:shop.p()", schemaName: "shop", name: "p", kind: "procedure" } });
    expect(maria.units[0]!.dynamicSqlLines).toEqual([3, 4]);
    expect(maria.units[0]!.statements.map((s) => [s.kind, s.line, s.objectIds])).toEqual([["call", 5, ["procedure:shop.p_other()"]]]);
  });

  it("reads MariaDB # and -- comments but not # inside PostgreSQL", () => {
    const maria = run("BEGIN\n # step one\n -- step two\n SELECT 1;\nEND", { dialect: "mariadb" });
    expect(maria.units[0]!.comments).toEqual([
      { line: 2, text: "step one" },
      { line: 3, text: "step two" },
    ]);
    const pg = run("select a #> b from orders");
    expect(pg.units[0]!.comments).toEqual([]);
  });

  it("strips comment markers and block comment decoration, drops empty comments, truncates long ones", () => {
    const evidence = run(`/*\n * first line\n */\n-- \n-- ${"x".repeat(500)}\nselect 1;`, { limits: { commentChars: 20 } });
    expect(evidence.units[0]!.comments[0]).toEqual({ line: 1, text: "first line" });
    expect(evidence.units[0]!.comments[1]!.text).toHaveLength(20);
    expect(evidence.units[0]!.comments).toHaveLength(2);
  });

  it("folds whitespace in snippets and cuts them at snippetChars", () => {
    const evidence = run(`select\n   a,\n\t b\n from orders where x = 1 and ${"y = 2 and ".repeat(50)} z = 3;`, { limits: { snippetChars: 40 } });
    const snippet = evidence.units[0]!.statements[0]!.snippet;
    expect(snippet).toHaveLength(40);
    expect(snippet.startsWith("select a, b from orders where")).toBe(true);
  });

  it("redacts a secret that falls inside a snippet", () => {
    const evidence = run("update app_users set password = 'hunter2', mail = 'a@b.co' where id = 1; select 1;");
    expect(evidence.units[0]!.statements[0]!.snippet).toBe("update app_users set password = ***, mail = '?' where id = 1");
  });
});

describe("extractSourceEvidence: Oracle package body", () => {
  const object = { id: "package:APP.PKG", schemaName: "APP", name: "PKG", kind: "package" as const };
  const source = `CREATE OR REPLACE PACKAGE PKG AS
  PROCEDURE add_order(p_id NUMBER);
  FUNCTION total RETURN NUMBER;
END PKG;
/
CREATE OR REPLACE PACKAGE BODY PKG AS
  g_count NUMBER := 0;
  -- adds an order, contact: ops@corp.com
  PROCEDURE add_order(p_id NUMBER) IS
    PROCEDURE inner_log IS
    BEGIN
      INSERT INTO log_t VALUES (1);
    END inner_log;
  BEGIN
    IF p_id > 0 THEN
      INSERT INTO orders VALUES (p_id);
    END IF;
    FOR r IN (SELECT * FROM customers) LOOP
      helper();
    END LOOP;
    inner_log;
  EXCEPTION WHEN OTHERS THEN NULL;
  END add_order;

  FUNCTION total RETURN NUMBER IS
    v NUMBER;
  BEGIN
    SELECT CASE WHEN COUNT(*) > 0 THEN 1 ELSE 0 END INTO v FROM orders;
    EXECUTE IMMEDIATE 'truncate table log_t';
    RETURN v;
  END total;
BEGIN
  g_count := 1;
END PKG;`;

  it("splits the body into one unit per top-level routine and ignores spec-only declarations", () => {
    const evidence = run(source, { dialect: "oracle", object });
    expect(evidence.status).toBe("complete");
    expect(evidence.units.map((u) => [u.name, u.startLine, u.endLine])).toEqual([
      ["PKG", 1, 34],
      ["add_order", 9, 23],
      ["total", 25, 31],
    ]);
  });

  it("attributes statements, references, comments and dynamic SQL to the routine that contains them", () => {
    const evidence = run(source, { dialect: "oracle", object });
    const add = evidence.units.find((u) => u.name === "add_order")!;
    expect(add.references.map((r) => r.objectId).sort()).toEqual(["procedure:APP.HELPER()", "table:APP.CUSTOMERS", "table:APP.LOG_T", "table:APP.ORDERS"]);
    expect(add.statements.map((s) => [s.kind, s.line])).toEqual([["insert", 12], ["insert", 16], ["select", 18]]);
    expect(add.comments).toEqual([]);
    const total = evidence.units.find((u) => u.name === "total")!;
    expect(total.dynamicSqlLines).toEqual([29]);
    expect(total.references.map((r) => r.objectId)).toEqual(["table:APP.ORDERS"]);
    expect(total.statements.map((s) => s.kind)).toEqual(["select"]);
  });

  it("keeps text outside the routines (spec, globals, comments, package init) in the leading object-level unit", () => {
    const evidence = run(source, { dialect: "oracle", object });
    const head = evidence.units[0]!;
    expect(head.name).toBe("PKG");
    expect(head.comments).toEqual([{ line: 8, text: "adds an order, contact: ***" }]);
  });

  it("falls back to one partial unit when the routines cannot be delimited", () => {
    const broken = `CREATE PACKAGE BODY PKG AS\n  PROCEDURE a IS\n  BEGIN\n    IF x THEN\n      INSERT INTO orders VALUES (1);\n  END a;\n  PROCEDURE b IS BEGIN NULL; END b;\nEND PKG;`;
    const evidence = run(broken, { dialect: "oracle", object });
    expect(evidence.status).toBe("partial");
    expect(evidence.units).toHaveLength(1);
    expect(evidence.units[0]!.name).toBe("PKG");
    expect(evidence.units[0]!.references.map((r) => r.objectId)).toEqual(["table:APP.ORDERS"]);
  });

  it("is complete as one unit for a package without routines", () => {
    const evidence = run("CREATE PACKAGE PKG AS\n  g NUMBER;\nEND PKG;", { dialect: "oracle", object });
    expect(evidence.status).toBe("complete");
    expect(evidence.units).toHaveLength(1);
  });

  it("only splits packages; a standalone procedure with nested routines stays one unit", () => {
    const proc = { id: "procedure:APP.P()", schemaName: "APP", name: "P", kind: "procedure" as const };
    const evidence = run("CREATE PROCEDURE P IS\n  PROCEDURE inner_p IS BEGIN NULL; END;\nBEGIN\n  inner_p;\nEND;", { dialect: "oracle", object: proc });
    expect(evidence.units.map((u) => u.name)).toEqual(["P"]);
  });
});

describe("extractSourceEvidence: MariaDB procedure", () => {
  it("handles backtick names, version comments and CALL", () => {
    const evidence = run("CREATE PROCEDURE `p_main`()\nBEGIN\n  /* cleanup, call 010 9999 0000 */\n  DELETE FROM `shop`.`log_t` WHERE id < 10;\n  INSERT INTO orders SELECT * FROM customers;\n  CALL p_other();\nEND", {
      dialect: "mariadb",
      object: { id: "procedure:shop.p_main()", schemaName: "shop", name: "p_main", kind: "procedure" },
    });
    expect(evidence.status).toBe("complete");
    expect(evidence.units[0]!.statements.map((s) => [s.kind, s.line])).toEqual([["delete", 4], ["insert", 5], ["call", 6]]);
    expect(evidence.references.map((r) => r.objectId)).toEqual(["table:shop.log_t", "table:shop.orders", "table:shop.customers", "procedure:shop.p_other()"]);
  });
});

describe("extractSourceEvidence: no source and unavailable evidence", () => {
  it("returns no_source with only catalog references when there is no source (tables)", () => {
    const evidence = run(undefined, { object: { id: "table:public.orders", schemaName: "public", name: "orders", kind: "table" }, catalog: ["table:public.customers", "table:public.customers"] });
    expect(evidence).toEqual({
      objectId: "table:public.orders",
      extractorVersion: EVIDENCE_EXTRACTOR_VERSION,
      status: "no_source",
      references: [{ objectId: "table:public.customers", origin: "catalog", estimated: false, lines: [] }],
      units: [],
      redactions: 0,
    });
  });

  it("builds permission_denied, failed and unsupported evidence with a stable code and no hash", () => {
    const denied = evidenceWithoutSource({ objectId: "view:public.v", status: "permission_denied", errorCode: "PERMISSION_DENIED", catalogReferences: ["table:public.orders"] });
    expect(denied).toMatchObject({ status: "permission_denied", errorCode: "PERMISSION_DENIED", units: [], redactions: 0 });
    expect(denied.sourceHash).toBeUndefined();
    expect(denied.references).toHaveLength(1);
    expect(evidenceWithoutSource({ objectId: "x", status: "unsupported", catalogReferences: [] }).errorCode).toBeUndefined();
  });
});

describe("extractSourceEvidence: limits", () => {
  it("analyses only the first maxSourceBytes and says truncated", () => {
    const line = "select 1 from orders;\n";
    const source = line.repeat(100);
    const evidence = run(source, { limits: { maxSourceBytes: line.length * 10 + 8 } });
    expect(evidence.status).toBe("truncated");
    expect(evidence.units[0]!.statements).toHaveLength(11);
    expect(evidence.sourceBytes).toBeUndefined(); // the server records the real size
  });

  it("does not cut a multi-byte character in half when truncating", () => {
    const evidence = run("-- 한글한글한글\nselect 1;", { limits: { maxSourceBytes: 8 } });
    expect(evidence.status).toBe("truncated");
    expect(JSON.stringify(evidence)).not.toContain("�");
  });

  it("keeps maxUnits units and reports partial", () => {
    const routines = Array.from({ length: 5 }, (_, i) => `  PROCEDURE r${i} IS BEGIN INSERT INTO orders VALUES (${i}); END r${i};`).join("\n");
    const evidence = run(`CREATE PACKAGE BODY PKG AS\n${routines}\nEND PKG;`, { dialect: "oracle", object: { id: "package:APP.PKG", schemaName: "APP", name: "PKG", kind: "package" }, limits: { maxUnits: 3 } });
    expect(evidence.status).toBe("partial");
    expect(evidence.units).toHaveLength(3);
    expect(evidence.references.map((r) => r.objectId)).toEqual(["table:APP.ORDERS"]);
  });

  it("caps statements and comments per unit and marks the unit truncated", () => {
    const text = Array.from({ length: 10 }, (_, i) => `-- c${i}\nselect ${i} from orders;`).join("\n");
    const evidence = run(text, { limits: { maxStatementsPerUnit: 4, maxCommentsPerUnit: 3 } });
    const unit = evidence.units[0]!;
    expect(unit.statements).toHaveLength(4);
    expect(unit.comments).toHaveLength(3);
    expect(unit.truncated).toBe(true);
    expect(evidence.status).toBe("complete");
  });

  it("drops trailing units until the serialized evidence fits maxEvidenceBytes and says partial", () => {
    const routines = Array.from({ length: 20 }, (_, i) => `  PROCEDURE r${i} IS BEGIN INSERT INTO orders VALUES (${i}); -- note ${"n".repeat(100)}\n END r${i};`).join("\n");
    const object = { id: "package:APP.PKG", schemaName: "APP", name: "PKG", kind: "package" as const };
    const source = `CREATE PACKAGE BODY PKG AS\n${routines}\nEND PKG;`;
    const full = run(source, { dialect: "oracle", object });
    const size = (e: SourceEvidenceDto) => new TextEncoder().encode(JSON.stringify(e)).length;
    const limited = run(source, { dialect: "oracle", object, limits: { maxEvidenceBytes: Math.floor(size(full) / 2) } });
    expect(limited.status).toBe("partial");
    expect(limited.units.length).toBeGreaterThan(0);
    expect(limited.units.length).toBeLessThan(full.units.length);
    expect(size(limited)).toBeLessThanOrEqual(Math.floor(size(full) / 2));
    expect(limited.units.map((u) => u.name)).toEqual(full.units.slice(0, limited.units.length).map((u) => u.name));
  });

  it("has documented defaults", () => {
    expect(DEFAULT_EVIDENCE_LIMITS).toEqual({ maxSourceBytes: 262144, maxUnits: 50, maxStatementsPerUnit: 30, snippetChars: 300, maxCommentsPerUnit: 20, commentChars: 200, maxEvidenceBytes: 65536 });
  });

  it("copes with empty and whitespace-only source", () => {
    const evidence = run("   \n");
    expect(evidence.status).toBe("complete");
    expect(evidence.units).toHaveLength(1);
    expect(evidence.units[0]).toMatchObject({ statements: [], comments: [], references: [], dynamicSqlLines: [] });
  });
});

describe("extractSourceEvidence: pg_get_functiondef output", () => {
  it("scans the dollar-quoted body as code and keeps the header out of the way", () => {
    const source = `CREATE OR REPLACE FUNCTION public.fn_pg(p_id integer)\n RETURNS void\n LANGUAGE plpgsql\nAS $function$\nBEGIN\n  DELETE FROM orders WHERE id = p_id; -- remove\n  EXECUTE 'drop table customers';\nEND;\n$function$\n`;
    const evidence = run(source);
    expect(evidence.units[0]!.statements.map((s) => [s.kind, s.line, s.objectIds])).toEqual([["delete", 6, ["table:public.orders"]]]);
    expect(evidence.units[0]!.comments).toEqual([{ line: 6, text: "remove" }]);
    expect(evidence.units[0]!.dynamicSqlLines).toEqual([7]);
    expect(evidence.references.map((r) => r.objectId)).toEqual(["table:public.orders"]);
    expect(evidence.units[0]!.endLine).toBe(9);
  });

  it("leaves views alone (no dollar unwrapping outside routines)", () => {
    const evidence = run("CREATE VIEW v AS SELECT '$$ orders $$' FROM customers;", { object: { id: "view:public.v", schemaName: "public", name: "v", kind: "view" } });
    expect(evidence.references.map((r) => r.objectId)).toEqual(["table:public.customers"]);
  });
});
