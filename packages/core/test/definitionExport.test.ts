import { describe, expect, it } from "vitest";
import { marked } from "marked";
import type { ColumnMetadata, DefinitionExportInput, SchemaObjectMetadata } from "../src";
import { buildDefinitionDocument, renderDefinitionMarkdown } from "../src";

const col = (table: string, name: string, ordinal: number, extra: Partial<ColumnMetadata> = {}): ColumnMetadata => ({
  id: `column:${table}.${name}`,
  tableId: `table:${table}`,
  name,
  ordinal,
  dataType: "integer",
  nullable: true,
  searchText: name,
  ...extra,
});
const table = (schema: string, name: string, extra: Partial<SchemaObjectMetadata> = {}): SchemaObjectMetadata =>
  ({ id: `table:${schema}.${name}`, schemaId: `schema:${schema}`, name, kind: "table", searchText: name, ...extra }) as SchemaObjectMetadata;

function input(overrides: Partial<DefinitionExportInput> = {}): DefinitionExportInput {
  return {
    connectionName: "운영 DB",
    databaseKind: "postgres",
    collection: { id: "col-1", startedAt: "2026-01-01T00:00:00.000Z", completedAt: "2026-01-01T00:05:00.000Z" },
    exportedBy: "홍길동",
    exportedAt: "2026-02-03T04:05:06.000Z",
    scope: "연결 전체",
    schemas: [
      { id: "schema:sales", catalogId: "c", name: "sales" },
      { id: "schema:hr", catalogId: "c", name: "hr" },
    ],
    objects: [],
    missingObjectCount: 0,
    columns: {},
    primaryKeys: {},
    foreignKeys: {},
    indexes: {},
    references: { objects: {}, columns: {} },
    objectOverlays: {},
    columnOverlays: {},
    relations: [],
    ...overrides,
  };
}

const orders = table("sales", "orders", { comment: "주문 | 헤더", rowCount: 1200, rowCountAnalyzedAt: "2026-01-01T00:00:00.000Z" } as Partial<SchemaObjectMetadata>);
const customers = table("sales", "customers", { comment: "고객" });
const view = { id: "view:sales.v_orders", schemaId: "schema:sales", name: "v_orders", kind: "view", searchText: "v" } as SchemaObjectMetadata;
const proc = { id: "procedure:sales.p()", schemaId: "schema:sales", name: "p", kind: "procedure", searchText: "p", signature: [] } as SchemaObjectMetadata;
const employees = table("hr", "employees");

function rich(): DefinitionExportInput {
  return input({
    objects: [view, proc, orders, employees, customers],
    columns: {
      [orders.id]: [col("sales.orders", "customer_id", 2, { comment: "고객 번호\n(FK)" }), col("sales.orders", "id", 1, { nullable: false, defaultValue: "nextval('s')", comment: "a|b" })],
      [customers.id]: [col("sales.customers", "id", 1, { nullable: false })],
      [view.id]: [col("sales.v_orders", "id", 1)],
    },
    primaryKeys: { [orders.id]: [{ id: "pk", tableId: orders.id, name: "orders_pk", columnIds: ["column:sales.orders.id"] }], [customers.id]: [{ id: "pk2", tableId: customers.id, name: "customers_pk", columnIds: ["column:sales.customers.id"] }] },
    foreignKeys: { [orders.id]: [{ id: "fk", name: "orders_customer_fk", sourceTableId: orders.id, sourceColumnIds: ["column:sales.orders.customer_id"], targetTableId: customers.id, targetColumnIds: ["column:sales.customers.id"] }] },
    indexes: {
      [orders.id]: [
        { id: "i1", tableId: orders.id, name: "orders_cust_idx", unique: false, columnIds: ["column:sales.orders.customer_id"] },
        { id: "i2", tableId: orders.id, name: "orders_uq", unique: true, columnIds: ["column:sales.orders.id", "column:sales.orders.customer_id"] },
      ],
    },
    references: {
      objects: { [customers.id]: { schemaName: "sales", name: "customers", kind: "table" }, [employees.id]: { schemaName: "hr", name: "employees", kind: "table" } },
      columns: { "column:sales.customers.id": "id", "column:hr.employees.id": "id", "column:sales.orders.id": "id", "column:sales.orders.customer_id": "customer_id" },
    },
    objectOverlays: { [orders.id]: { version: 1, comment: "주문 팀설명", note: "메모", tags: ["핵심", "b"], usageStatus: "active", updatedAt: "x" } },
    columnOverlays: { "column:sales.orders.customer_id": { version: 1, comment: "팀 고객", personalInfo: true, sensitive: { status: "confirmed", category: "phone" }, encrypted: false, updatedAt: "x" }, "column:sales.orders.id": { version: 1, personalInfo: false, sensitive: { status: "dismissed", category: "email" }, encrypted: true, updatedAt: "x" } },
    relations: [
      { id: "r1", relationType: "virtual_fk", sourceTableId: orders.id, sourceColumnId: "column:sales.orders.customer_id", targetTableId: employees.id, targetColumnId: "column:hr.employees.id", label: "담당자", createdAt: "x", updatedAt: "x" },
      { id: "r2", relationType: "semantic", sourceTableId: orders.id, targetTableId: employees.id, label: "무시", createdAt: "x", updatedAt: "x" },
    ],
    dependencies: { edges: [{ id: "d", sourceObjectId: view.id, targetObjectId: orders.id, origin: "catalog" }] },
  });
}

describe("buildDefinitionDocument", () => {
  it("fills the cover rows", () => {
    const doc = buildDefinitionDocument(input());
    expect(doc.cover).toEqual([
      ["연결 이름", "운영 DB"],
      ["DB 종류", "postgres"],
      ["수집 시각", "2026-01-01T00:05:00.000Z"],
      ["수집 id", "col-1"],
      ["내보낸 사람", "홍길동"],
      ["내보낸 시각", "2026-02-03T04:05:06.000Z"],
      ["범위", "연결 전체"],
    ]);
  });

  it("orders objects by schema, kind, name and numbers them; only table and view get sections", () => {
    const doc = buildDefinitionDocument(rich());
    expect(doc.list.headers).toEqual(["번호", "스키마", "이름", "종류", "DB 주석", "팀 설명", "태그", "사용 상태", "추정 행 수", "링크"]);
    expect(doc.list.rows.map((r) => [r.cells[0], r.cells[1], r.cells[2], r.cells[3]])).toEqual([
      [1, "hr", "employees", "table"],
      [2, "sales", "customers", "table"],
      [3, "sales", "orders", "table"],
      [4, "sales", "v_orders", "view"],
      [5, "sales", "p", "procedure"],
    ]);
    expect(doc.sections.map((s) => s.title)).toEqual(["hr.employees", "sales.customers", "sales.orders", "sales.v_orders"]);
    expect(doc.list.rows.map((r) => r.sectionKey)).toEqual(["obj-1", "obj-2", "obj-3", "obj-4", undefined]);
    expect(doc.sections.map((s) => s.key)).toEqual(["obj-1", "obj-2", "obj-3", "obj-4"]);
  });

  it("is deterministic regardless of input order", () => {
    const a = rich();
    const b = rich();
    b.objects = [...b.objects].reverse();
    expect(buildDefinitionDocument(b)).toEqual(buildDefinitionDocument(a));
  });

  it("puts overlay values, row estimate and status into the list row", () => {
    const row = buildDefinitionDocument(rich()).list.rows[2];
    expect(row.cells).toEqual([3, "sales", "orders", "table", "주문 | 헤더", "주문 팀설명", "핵심, b", "active", 1200, "sales.orders"]);
  });

  it("builds the section head", () => {
    const section = buildDefinitionDocument(rich()).sections[2];
    expect(section.head).toEqual([
      ["스키마.이름", "sales.orders"],
      ["종류", "table"],
      ["DB 주석", "주문 | 헤더"],
      ["팀 설명", "주문 팀설명"],
      ["팀 메모", "메모"],
      ["태그", "핵심, b"],
      ["추정 행 수", "추정 1200 (통계 2026-01-01T00:00:00.000Z)"],
    ]);
  });

  it("builds column rows in ordinal order with PK, FK, virtual FK, index and flags", () => {
    const { columns } = buildDefinitionDocument(rich()).sections[2];
    expect(columns.headers).toEqual(["No", "열 이름", "데이터 타입", "NULL 허용", "기본값", "PK", "FK", "인덱스", "DB 주석", "팀 설명", "팀 메모", "민감정보", "암호화"]);
    expect(columns.rows).toEqual([
      [1, "id", "integer", "N", "nextval('s')", 1, "", "orders_uq (UQ)", "a|b", "", "", "", "Y"],
      [2, "customer_id", "integer", "Y", "", "", "→ sales.customers.id, → hr.employees.id (가상)", "orders_cust_idx, orders_uq (UQ)", "고객 번호\n(FK)", "팀 고객", "", "전화번호", ""],
    ]);
  });

  it("builds key and index rows including virtual FKs", () => {
    const { keys } = buildDefinitionDocument(rich()).sections[2];
    expect(keys.headers).toEqual(["종류", "이름", "열", "대상"]);
    expect(keys.rows).toEqual([
      ["PK", "orders_pk", "id", ""],
      ["FK", "orders_customer_fk", "customer_id", "sales.customers (id)"],
      ["가상 FK", "담당자", "customer_id", "hr.employees (id)"],
      ["인덱스", "orders_cust_idx", "customer_id", ""],
      ["유니크 인덱스", "orders_uq", "id, customer_id", ""],
    ]);
  });

  it("lists direct users of an object only when dependencies were collected and exist", () => {
    const doc = buildDefinitionDocument(rich());
    expect(doc.sections[2].usedBy?.headers).toEqual(["종류", "스키마", "이름", "출처"]);
    expect(doc.sections[2].usedBy?.rows).toEqual([["view", "sales", "v_orders", "카탈로그"]]);
    expect(doc.sections[1].usedBy).toBeUndefined(); // customers: nobody
    const none = rich();
    delete none.dependencies;
    expect(buildDefinitionDocument(none).sections[2].usedBy).toBeUndefined();
  });

  it("leaves empty values blank and views without keys have empty tables", () => {
    const section = buildDefinitionDocument(rich()).sections[3];
    expect(section.head).toContainEqual(["DB 주석", ""]);
    expect(section.head).toContainEqual(["추정 행 수", ""]);
    expect(section.keys.rows).toEqual([]);
    expect(section.columns.rows).toEqual([[1, "id", "integer", "Y", "", "", "", "", "", "", "", "", ""]]);
  });

  it("an object with no columns yields an empty column table", () => {
    const doc = buildDefinitionDocument(input({ objects: [customers] }));
    expect(doc.sections[0].columns.rows).toEqual([]);
  });

  it("notes objects that were not found", () => {
    expect(buildDefinitionDocument(input({ missingObjectCount: 3 })).list.footnote).toBe("찾을 수 없는 객체 3개");
    expect(buildDefinitionDocument(input()).list.footnote).toBeUndefined();
  });

  it("falls back to the id when a referenced name is unknown", () => {
    const i = rich();
    i.objects = i.objects.filter((o) => o.id !== customers.id);
    delete i.columns[customers.id];
    i.references = { objects: {}, columns: {} };
    const keys = buildDefinitionDocument(i).sections.find((s) => s.title === "sales.orders")!.keys.rows;
    expect(keys[1][3]).toBe(`${customers.id} (column:sales.customers.id)`);
  });
});

describe("renderDefinitionMarkdown", () => {
  const md = renderDefinitionMarkdown(buildDefinitionDocument(rich()));

  it("starts with the title and cover and has no BOM", () => {
    expect(md.startsWith("# 운영 DB 테이블 정의서\n")).toBe(true);
    expect(md).toContain("| 연결 이름 | 운영 DB |");
    expect(md.charCodeAt(0)).not.toBe(0xfeff);
  });

  it("escapes pipes, turns newlines into <br> and keeps Korean", () => {
    expect(md).toContain("주문 \\| 헤더");
    expect(md).toContain("고객 번호<br>(FK)");
    expect(md).toContain("a\\|b");
    expect(md).not.toMatch(/고객 번호\n/);
  });

  it("escapes raw html", () => {
    const i = input({ objects: [table("sales", "t", { comment: "<script>x</script> & y" })] });
    const out = renderDefinitionMarkdown(buildDefinitionDocument(i));
    expect(out).toContain("&lt;script&gt;x&lt;/script&gt; &amp; y");
  });

  it("links the list to anchored sections", () => {
    expect(md).toContain('<a id="obj-3"></a>');
    expect(md).toContain("## sales.orders");
    expect(md).toContain("[sales.orders](#obj-3)");
    expect(md.indexOf('<a id="obj-3"></a>')).toBeLessThan(md.indexOf("## sales.orders"));
    // procedure: listed, no link, no section
    expect(md).not.toContain("## sales.p");
  });

  it("every table row has the same column count as its header", () => {
    for (const block of md.split("\n\n")) {
      const lines = block.split("\n").filter((l) => l.startsWith("|"));
      if (lines.length === 0) continue;
      const count = (line: string) => line.replace(/\\\|/g, "").split("|").length;
      for (const line of lines) expect(count(line), line).toBe(count(lines[0]));
    }
  });

  it("writes the footnote and the used-by section", () => {
    const out = renderDefinitionMarkdown(buildDefinitionDocument({ ...rich(), missingObjectCount: 2 }));
    expect(out).toContain("찾을 수 없는 객체 2개");
    expect(out).toContain("### 이 객체를 사용하는 객체");
  });

  it("renders empty tables as a placeholder line, not a broken table", () => {
    const out = renderDefinitionMarkdown(buildDefinitionDocument(input({ objects: [customers] })));
    expect(out).toContain("_없음_");
  });

  it("neutralizes link-breaking characters in link text", () => {
    const out = renderDefinitionMarkdown(buildDefinitionDocument(input({ objects: [table("sales", "a]b")] })));
    expect(out).toContain("[sales.a\\]b](#obj-1)");
  });
});

describe("GPTWEB-24 review fixes", () => {
  it("lists only the object's own FKs as constraints, not edges that merely point at it", () => {
    const edge = { id: "fk", name: "orders_customer_fk", sourceTableId: orders.id, sourceColumnIds: ["column:sales.orders.customer_id"], targetTableId: customers.id, targetColumnIds: ["column:sales.customers.id"] };
    const doc = buildDefinitionDocument(
      input({
        objects: [customers],
        columns: { [customers.id]: [col("sales.customers", "id", 1)] },
        foreignKeys: { [customers.id]: [edge] }, // repository returns the edge under both endpoints
      }),
    );
    expect(doc.sections[0].keys.rows.filter((row) => row[0] === "FK")).toEqual([]);
    const own = buildDefinitionDocument(
      input({ objects: [orders], columns: { [orders.id]: [col("sales.orders", "customer_id", 1)] }, foreignKeys: { [orders.id]: [edge] } }),
    );
    expect(own.sections[0].keys.rows.filter((row) => row[0] === "FK")).toHaveLength(1);
  });

  it("neutralizes HTML and Markdown syntax in headings", () => {
    const evil = table("sales", "<img src=x onerror=alert(1)>");
    const out = renderDefinitionMarkdown(buildDefinitionDocument(input({ connectionName: "<script>x</script> # *a*", objects: [evil] })));
    expect(out).not.toMatch(/<img|<script/);
    const headings = out.split("\n").filter((line) => /^#{1,2} /.test(line));
    for (const line of headings) {
      expect(line).not.toContain("<");
    }
    const tokens = marked.lexer(out);
    const h2 = tokens.find((t) => t.type === "heading" && t.depth === 2 && t.text !== "객체 목록") as { text: string } | undefined;
    expect(h2).toBeDefined();
    const rendered = marked.parse(out) as string;
    expect(rendered).not.toContain("<img");
    expect(rendered).not.toContain("<script");
  });

  it("keeps a cell with a backslash before a pipe in one cell", () => {
    const tricky = table("sales", "t", { comment: "a\\|b \\" } as Partial<SchemaObjectMetadata>);
    const out = renderDefinitionMarkdown(buildDefinitionDocument(input({ objects: [tricky] })));
    const list = marked.lexer(out).find((t) => t.type === "table") as unknown as { header: unknown[]; rows: { text: string }[][] };
    const tables = marked.lexer(out).filter((t) => t.type === "table") as unknown as { header: unknown[]; rows: { text: string }[][] }[];
    expect(list).toBeDefined();
    for (const tbl of tables) {
      for (const row of tbl.rows) {
        expect(row).toHaveLength(tbl.header.length);
      }
    }
    expect(out).toContain("a\\\\\\|b");
  });
});
