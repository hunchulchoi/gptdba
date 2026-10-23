import { describe, expect, it } from "vitest";
import { createReferenceResolver, createReferenceScanner, extractReferencedObjects, ReferenceCandidate } from "../src";

const c = (schemaName: string, name: string, kind: ReferenceCandidate["kind"], id = `${kind}:${schemaName}.${name}`): ReferenceCandidate => ({ id, schemaName, name, kind });

describe("createReferenceResolver (postgres)", () => {
  const candidates = [
    c("public", "orders", "table"),
    c("public", "customers", "table"),
    c("app", "orders", "table"),
    c("app", "v_orders", "view"),
    c("app", "refresh", "procedure", "procedure:app.refresh()"),
    c("app", "trg_fn", "function", "function:app.trg_fn()"),
    c("sales", "Mixed Case", "table"),
    c("sales", "order_trg", "trigger"),
    c("util", "only_here", "table"),
    c("a1", "dup", "table"),
    c("a2", "dup", "table"),
    c("app", "f", "function", "function:app.f(integer)"),
    c("app", "f", "function", "function:app.f(text)"),
  ];
  const resolve = createReferenceResolver(candidates, "postgres");

  it("resolves unqualified names against the default schema first", () => {
    expect(resolve("select * from orders", "app", "x")).toEqual(["table:app.orders"]);
    expect(resolve("select * from orders", "public", "x")).toEqual(["table:public.orders"]);
  });

  it("resolves qualified names exactly, ignoring the default schema", () => {
    expect(resolve("select * from public.orders o join app.v_orders v on true", "app", "x")).toEqual(["table:public.orders", "view:app.v_orders"]);
  });

  it("falls back to a unique name across schemas and skips ambiguous ones", () => {
    expect(resolve("select * from only_here", "app", "x")).toEqual(["table:util.only_here"]);
    expect(resolve("select * from dup", "app", "x")).toEqual([]);
  });

  it("folds unquoted identifiers to lower case and keeps quoted ones exact", () => {
    expect(resolve("SELECT * FROM PUBLIC.ORDERS", "app", "x")).toEqual(["table:public.orders"]);
    expect(resolve('select * from sales."Mixed Case"', "app", "x")).toEqual(["table:sales.Mixed Case"]);
    expect(resolve('select * from sales."mixed case"', "app", "x")).toEqual([]);
  });

  it("never resolves to triggers and never to the source itself", () => {
    expect(resolve("select order_trg from sales.order_trg", "sales", "x")).toEqual([]);
    expect(resolve("select * from orders", "app", "table:app.orders")).toEqual([]);
  });

  it("ignores comments and string literals", () => {
    const sql = `select 1 -- from customers
      /* join public.customers */ from 'orders' where x = 'it''s customers' and y = $$ orders $$ and z = $tag$ customers $tag$`;
    expect(resolve(sql, "app", "x")).toEqual([]);
  });

  it("does not treat # as a comment for postgres", () => {
    expect(resolve("select a #> b from customers", "public", "x")).toEqual(["table:public.customers"]);
  });

  it("resolves the table of an alias.column chain and a schema-qualified call", () => {
    expect(resolve("select orders.id, app.refresh() from x", "public", "x")).toEqual(["table:public.orders", "procedure:app.refresh()"]);
  });

  it("links every overload of a routine in the same schema", () => {
    expect(resolve("select f(1)", "app", "x")).toEqual(["function:app.f(integer)", "function:app.f(text)"]);
  });

  it("returns each object once, in order of first mention", () => {
    expect(resolve("select * from customers c join orders o on 1=1 join customers c2 on 1=1", "public", "x")).toEqual([
      "table:public.customers",
      "table:public.orders",
    ]);
  });

  it("is fast on large bodies", () => {
    const body = "select a.x, b.y from customers a join orders b on a.id = b.id where z = 'text' -- c\n".repeat(20000);
    const started = Date.now();
    expect(resolve(body, "public", "x")).toHaveLength(2);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("createReferenceResolver (oracle)", () => {
  const resolve = createReferenceResolver([c("APP", "ORDERS", "table"), c("APP", "orders", "table", "table:APP.orders")], "oracle");

  it("folds unquoted identifiers to upper case", () => {
    expect(resolve("select * from orders", "APP", "x")).toEqual(["table:APP.ORDERS"]);
    expect(resolve('select * from "orders"', "APP", "x")).toEqual(["table:APP.orders"]);
  });
});

describe("createReferenceResolver (mariadb)", () => {
  const resolve = createReferenceResolver([c("shop", "Orders", "table"), c("shop", "p", "procedure")], "mariadb");

  it("compares case-insensitively and understands backticks", () => {
    expect(resolve("SELECT * FROM `shop`.`ORDERS`", "other", "x")).toEqual(["table:shop.Orders"]);
    expect(resolve("select * from orders", "shop", "x")).toEqual(["table:shop.Orders"]);
  });

  it("treats # as a comment and double quotes as strings", () => {
    expect(resolve('select "orders" # from orders\n from p', "shop", "x")).toEqual(["procedure:shop.p"]);
  });

  it("ignores backslash-escaped quotes inside strings", () => {
    expect(resolve("select 'a\\' orders' from p", "shop", "x")).toEqual(["procedure:shop.p"]);
  });
});

describe("extractReferencedObjects", () => {
  it("is the one-shot form of the resolver", () => {
    expect(extractReferencedObjects("select * from t", { candidates: [c("s", "t", "table")], dialect: "postgres", defaultSchemaName: "s", selfId: "view:s.v" })).toEqual(["table:s.t"]);
  });
});

describe("mariadb case-sensitive table names (lower_case_table_names=0)", () => {
  const candidates = [
    { id: "table:db.Orders", schemaName: "db", name: "Orders", kind: "table" as const },
    { id: "table:db.orders", schemaName: "db", name: "orders", kind: "table" as const },
  ];
  it("prefers the exact-case match when names differ only by case", () => {
    expect(extractReferencedObjects("select * from `db`.`Orders` join db.orders", { candidates, dialect: "mariadb", defaultSchemaName: "db" }).sort()).toEqual(["table:db.Orders", "table:db.orders"]);
    expect(extractReferencedObjects("select * from Orders", { candidates, dialect: "mariadb", defaultSchemaName: "db" })).toEqual(["table:db.Orders"]);
  });
  it("still skips a case-insensitive match that is ambiguous and matches neither exactly", () => {
    expect(extractReferencedObjects("select * from ORDERS", { candidates, dialect: "mariadb", defaultSchemaName: "db" })).toEqual([]);
  });
});

describe("reference parser hardening", () => {
  const tables = [c("public", "orders", "table"), c("other", "orders", "table"), c("public", "customers", "table")];
  const pg = createReferenceResolver(tables, "postgres");
  const maria = createReferenceResolver(tables, "mariadb");
  const ora = createReferenceResolver([c("APP", "ORDERS", "table")], "oracle");

  it("terminates on a stray backtick in non-MariaDB dialects (no infinite loop)", () => {
    expect(pg("SELECT 1 ` 2 FROM orders", "public", "x")).toEqual(["table:public.orders"]);
    expect(ora("SELECT 1 ` 2 FROM orders", "APP", "x")).toEqual(["table:APP.ORDERS"]);
    expect(pg("SELECT 1 ` 2", "public", "x")).toEqual([]);
  });

  it("consumes backslash escapes in postgres E'' strings", () => {
    expect(pg("SELECT E'it\\'s customers'; SELECT * FROM orders;", "public", "x")).toEqual(["table:public.orders"]);
    expect(pg("SELECT e'it\\'s customers'; SELECT * FROM orders;", "public", "x")).toEqual(["table:public.orders"]);
    expect(pg("SELECT 'a\\' FROM customers", "public", "x")).toEqual(["table:public.customers"]); // plain strings: no backslash escapes
  });

  it("allows whitespace and comments around qualification dots", () => {
    expect(pg("select * from other . orders", "public", "x")).toEqual(["table:other.orders"]);
    expect(pg("select * from other. orders", "public", "x")).toEqual(["table:other.orders"]);
    expect(pg("select * from other /* c */ .\n orders", "public", "x")).toEqual(["table:other.orders"]);
    expect(pg("select * from public.orders, other . orders", "public", "x")).toEqual(["table:public.orders", "table:other.orders"]);
  });

  it("nests block comments in postgres only", () => {
    expect(pg("/* outer /* inner */ customers */ SELECT 1", "public", "x")).toEqual([]);
    expect(maria("/* outer /* inner */ customers */ SELECT 1", "public", "x")).toEqual(["table:public.customers"]);
  });

  it("mariadb -- is a comment only before whitespace or at the end", () => {
    expect(maria("SELECT 10--1 FROM orders;", "public", "x")).toEqual(["table:public.orders"]);
    expect(maria("SELECT 1 -- customers\n FROM orders", "public", "x")).toEqual(["table:public.orders"]);
    expect(maria("SELECT 1 --", "public", "x")).toEqual([]);
    expect(pg("SELECT 10--1 FROM orders;", "public", "x")).toEqual([]);
  });
});

describe("createReferenceScanner (positions, GPTWEB-32)", () => {
  const candidates = [c("public", "orders", "table"), c("public", "customers", "table"), c("app", "f", "function", "function:app.f(integer)"), c("app", "f", "function", "function:app.f(text)")];

  it("reports every mention with the offset where its name starts", () => {
    const scan = createReferenceScanner(candidates, "postgres");
    const text = "select * from orders o\n join public.customers c on true\n where x in (select 1 from orders)";
    const seen: [string, number][] = [];
    scan(text, "public", "self", { onReference: (id, offset) => seen.push([id, offset]) });
    expect(seen).toEqual([
      ["table:public.orders", text.indexOf("orders")],
      ["table:public.customers", text.indexOf("public.customers")],
      ["table:public.orders", text.lastIndexOf("orders")],
    ]);
  });

  it("reports each overload of one routine at the same offset", () => {
    const scan = createReferenceScanner(candidates, "postgres");
    const seen: [string, number][] = [];
    scan("select app.f(1)", "public", undefined, { onReference: (id, offset) => seen.push([id, offset]) });
    expect(seen.map(([id]) => id).sort()).toEqual(["function:app.f(integer)", "function:app.f(text)"]);
    expect(new Set(seen.map(([, offset]) => offset))).toEqual(new Set([7]));
  });

  it("reports words, comments and punctuation but not what sits inside strings", () => {
    const scan = createReferenceScanner(candidates, "oracle");
    const text = "BEGIN -- note orders\n  x := 'select ; ( orders';\n /* c */ foo(1); END;";
    const words: string[] = [];
    const comments: string[] = [];
    const punct: string[] = [];
    scan(text, "PUBLIC", undefined, {
      onWord: (word) => words.push(word),
      onComment: (start, end) => comments.push(text.slice(start, end)),
      onPunctuation: (ch, offset) => punct.push(`${ch}${offset}`),
    });
    expect(words).toEqual(["BEGIN", "x", "foo", "END"]);
    expect(comments).toEqual(["-- note orders", "/* c */"]);
    expect(punct.map((p) => p[0])).toEqual([";", "(", ")", ";", ";"]);
  });

  it("keeps createReferenceResolver results identical (deduped, first mention order)", () => {
    const resolve = createReferenceResolver(candidates, "postgres");
    expect(resolve("select * from orders, customers, orders", "public")).toEqual(["table:public.orders", "table:public.customers"]);
  });
});
