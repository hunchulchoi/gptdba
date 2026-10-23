import { describe, expect, it } from "vitest";
import type { ObjectDiff } from "../src";
import { buildComparisonDocument, renderDefinitionMarkdown } from "../src";

const objects: ObjectDiff[] = [
  { objectId: "table:app_prod.audit", kind: "table", schemaName: "app_dev → app_prod", name: "audit", change: "added", objectFields: [], columns: [{ name: "id", change: "added", fields: [] }], keys: [{ type: "primaryKey", name: "audit_pkey", change: "added", from: null, to: "(id)" }] },
  { objectId: "table:app_dev.old|x", kind: "table", schemaName: "app_dev → app_prod", name: "old|x", change: "removed", objectFields: [], columns: [{ name: "id", change: "removed", fields: [] }], keys: [] },
  {
    objectId: "table:app_dev.orders",
    kind: "table",
    schemaName: "app_dev → app_prod",
    name: "orders",
    change: "changed",
    objectFields: [{ field: "comment", from: "a <b>", to: null }],
    columns: [
      { name: "note", change: "removed", fields: [] },
      { name: "qty", change: "changed", fields: [{ field: "dataType", from: "integer", to: "bigint" }] },
    ],
    keys: [{ type: "index", name: "orders_idx", change: "changed", from: "(id)", to: "UNIQUE (id)" }],
  },
];

const input = {
  comparisonName: "dev vs prod",
  databaseKind: "postgres",
  base: { connectionName: "dev", collection: { id: "c1", at: "2026-10-22T01:00:00Z" } },
  target: { connectionName: "prod", collection: { id: "c2", at: "2026-10-22T02:00:00Z" } },
  schemaMap: [{ base: "app_dev", target: "app_prod" }],
  includeComments: false,
  exportedBy: "Alice",
  exportedAt: "2026-10-23T09:00:00.000Z",
  filter: {},
  summary: { added: 1, removed: 1, changed: 1, unchanged: 5 },
  objects,
};

describe("buildComparisonDocument", () => {
  const doc = buildComparisonDocument(input);

  it("has a cover with both sides, the mapping and the summary", () => {
    const cover = Object.fromEntries(doc.cover);
    expect(doc.title).toBe("dev vs prod 환경 비교");
    expect(cover["기준 연결"]).toBe("dev");
    expect(cover["대상 연결"]).toBe("prod");
    expect(cover["기준 수집 시각"]).toBe("2026-10-22T01:00:00Z");
    expect(cover["스키마 매핑"]).toBe("app_dev → app_prod");
    expect(cover["주석 비교"]).toBe("제외");
    expect(cover["차이 요약"]).toBe("대상에만 1 · 기준에만 1 · 다름 1 · 같음 5");
    expect(cover["내보낸 사람"]).toBe("Alice");
  });

  it("describes an empty map and active filters", () => {
    const other = Object.fromEntries(buildComparisonDocument({ ...input, schemaMap: [], includeComments: true, filter: { kinds: ["table", "view"], change: "changed" } }).cover);
    expect(other["스키마 매핑"]).toBe("같은 이름끼리");
    expect(other["주석 비교"]).toBe("포함");
    expect(other["필터"]).toBe("종류: table, view / 변화: 다름");
  });

  it("lists every object once with a section each, in the given order", () => {
    expect(doc.list.headers).toEqual(["번호", "변화", "스키마", "이름", "종류", "열 변경", "키·인덱스 변경", "객체 속성 변경", "링크"]);
    expect(doc.list.rows.map((row) => row.cells.slice(0, 5))).toEqual([
      [1, "대상에만", "app_dev → app_prod", "audit", "table"],
      [2, "기준에만", "app_dev → app_prod", "old|x", "table"],
      [3, "다름", "app_dev → app_prod", "orders", "table"],
    ]);
    expect(doc.list.rows.map((row) => row.sectionKey)).toEqual(["obj-1", "obj-2", "obj-3"]);
    expect(doc.sections.map((section) => section.key)).toEqual(["obj-1", "obj-2", "obj-3"]);
  });

  it("counts column and key changes of a changed object, and the whole content of an added or removed one", () => {
    expect(doc.list.rows[2].cells.slice(5, 8)).toEqual(["삭제 1 · 변경 1", "변경 1", "comment"]);
    expect(doc.list.rows[0].cells.slice(5, 8)).toEqual(["열 1개", "키·인덱스 1개", ""]);
  });

  it("details columns and keys per object", () => {
    const section = doc.sections[2];
    expect(section.title).toBe("app_dev → app_prod.orders");
    expect(Object.fromEntries(section.head)["객체 속성 변경 comment"]).toBe("a <b> → (없음)");
    expect(section.columns.headers).toEqual(["열 이름", "변화", "항목", "기준 값", "대상 값"]);
    expect(section.columns.rows).toEqual([
      ["note", "기준에만", "", "", ""],
      ["qty", "다름", "dataType", "integer", "bigint"],
    ]);
    expect(section.keys.headers).toEqual(["종류", "이름", "변화", "기준", "대상"]);
    expect(section.keys.rows).toEqual([["인덱스", "orders_idx", "다름", "(id)", "UNIQUE (id)"]]);
    expect(doc.sections[0].keys.rows).toEqual([["PK", "audit_pkey", "대상에만", "", "(id)"]]);
  });

  it("renders as Markdown with escaped cells", () => {
    const md = renderDefinitionMarkdown(doc);
    expect(md).toContain("# dev vs prod 환경 비교");
    expect(md).toContain("old\\|x");
    expect(md).toContain("a &lt;b&gt; → (없음)");
    expect(md).not.toContain("<b>");
  });

  it("is empty-safe", () => {
    const empty = buildComparisonDocument({ ...input, objects: [], summary: { added: 0, removed: 0, changed: 0, unchanged: 7 } });
    expect(empty.list.rows).toEqual([]);
    expect(empty.sections).toEqual([]);
    expect(renderDefinitionMarkdown(empty)).toContain("_없음_");
  });
});
