import type { ChangeKind, ColumnChangeDto, KeyChangeDto, SchemaMappingDto } from "../api/contracts";
import type { DefinitionCell, DefinitionDocument, DefinitionListRow, DefinitionSection } from "./definitionExport";
import type { ObjectDiff } from "./schemaDiff";
import type { SchemaObjectKind } from "./types";

/**
 * GPTWEB-27 difference list as a format-neutral document. It reuses the GPTWEB-24 `DefinitionDocument` shape, so the
 * same Markdown (escaping included) and xlsx (sheet-name rules, text-only cells) renderers lay it out: the "열" table
 * of a section lists column differences, the "키·인덱스" table key and index differences.
 */
export interface EnvCompareExportInput {
  comparisonName: string;
  databaseKind: string;
  base: { connectionName: string; collection: { id: string; at: string } };
  target: { connectionName: string; collection: { id: string; at: string } };
  schemaMap: SchemaMappingDto[];
  includeComments: boolean;
  exportedBy: string;
  exportedAt: string;
  filter: { kinds?: SchemaObjectKind[]; change?: ChangeKind };
  /** Counts of the WHOLE comparison, not of the filtered list. */
  summary: { added: number; removed: number; changed: number; unchanged: number };
  /** The differences to list, in display order, with display ids. */
  objects: ObjectDiff[];
}

export const COMPARISON_LIST_HEADERS = ["번호", "변화", "스키마", "이름", "종류", "열 변경", "키·인덱스 변경", "객체 속성 변경", "링크"];
export const COMPARISON_COLUMN_HEADERS = ["열 이름", "변화", "항목", "기준 값", "대상 값"];
export const COMPARISON_KEY_HEADERS = ["종류", "이름", "변화", "기준", "대상"];

/** Read from the base's point of view. */
export const CHANGE_LABEL: Record<ChangeKind, string> = { added: "대상에만", removed: "기준에만", changed: "다름" };
const KEY_LABEL: Record<KeyChangeDto["type"], string> = { primaryKey: "PK", foreignKey: "FK", index: "인덱스" };
const NONE = "(없음)";

function counts(items: Array<{ change: ChangeKind }>): string {
  const n = { added: 0, removed: 0, changed: 0 };
  for (const item of items) {
    n[item.change] += 1;
  }
  const parts: string[] = [];
  if (n.added > 0) parts.push(`추가 ${n.added}`);
  if (n.removed > 0) parts.push(`삭제 ${n.removed}`);
  if (n.changed > 0) parts.push(`변경 ${n.changed}`);
  return parts.join(" · ");
}

function columnRows(columns: ColumnChangeDto[]): DefinitionCell[][] {
  const rows: DefinitionCell[][] = [];
  for (const column of columns) {
    if (column.fields.length === 0) {
      rows.push([column.name, CHANGE_LABEL[column.change], "", "", ""]);
    }
    for (const field of column.fields) {
      rows.push([column.name, CHANGE_LABEL[column.change], field.field, field.from ?? NONE, field.to ?? NONE]);
    }
  }
  return rows;
}

const keyRows = (keys: KeyChangeDto[]): DefinitionCell[][] => keys.map((key) => [KEY_LABEL[key.type], key.name, CHANGE_LABEL[key.change], key.from ?? "", key.to ?? ""]);

export function buildComparisonDocument(input: EnvCompareExportInput): DefinitionDocument {
  const filters: string[] = [];
  if (input.filter.kinds !== undefined) {
    filters.push(`종류: ${input.filter.kinds.join(", ")}`);
  }
  if (input.filter.change !== undefined) {
    filters.push(`변화: ${CHANGE_LABEL[input.filter.change]}`);
  }
  const { added, removed, changed, unchanged } = input.summary;
  const cover: [string, string][] = [
    ["비교 이름", input.comparisonName],
    ["DB 종류", input.databaseKind],
    ["기준 연결", input.base.connectionName],
    ["기준 수집 시각", input.base.collection.at],
    ["대상 연결", input.target.connectionName],
    ["대상 수집 시각", input.target.collection.at],
    ["스키마 매핑", input.schemaMap.length === 0 ? "같은 이름끼리" : input.schemaMap.map((entry) => `${entry.base} → ${entry.target}`).join(", ")],
    ["주석 비교", input.includeComments ? "포함" : "제외"],
    ["필터", filters.length === 0 ? "없음" : filters.join(" / ")],
    ["차이 요약", `대상에만 ${added} · 기준에만 ${removed} · 다름 ${changed} · 같음 ${unchanged}`],
    ["내보낸 사람", input.exportedBy],
    ["내보낸 시각", input.exportedAt],
  ];

  const rows: DefinitionListRow[] = [];
  const sections: DefinitionSection[] = [];
  input.objects.forEach((object, index) => {
    const key = `obj-${index + 1}`;
    const title = `${object.schemaName}.${object.name}`;
    const whole = object.change !== "changed";
    rows.push({
      cells: [
        index + 1,
        CHANGE_LABEL[object.change],
        object.schemaName,
        object.name,
        object.kind,
        whole ? (object.columns.length > 0 ? `열 ${object.columns.length}개` : "") : counts(object.columns),
        whole ? (object.keys.length > 0 ? `키·인덱스 ${object.keys.length}개` : "") : counts(object.keys),
        object.objectFields.map((field) => field.field).join(", "),
        title,
      ],
      sectionKey: key,
    });
    sections.push({
      key,
      title,
      head: [
        ["변화", CHANGE_LABEL[object.change]],
        ["스키마", object.schemaName],
        ["이름", object.name],
        ["종류", object.kind],
        ...object.objectFields.map((field): [string, string] => [`객체 속성 변경 ${field.field}`, `${field.from ?? NONE} → ${field.to ?? NONE}`]),
      ],
      columns: { headers: COMPARISON_COLUMN_HEADERS, rows: columnRows(object.columns) },
      keys: { headers: COMPARISON_KEY_HEADERS, rows: keyRows(object.keys) },
    });
  });

  return { title: `${input.comparisonName} 환경 비교`, cover, list: { headers: COMPARISON_LIST_HEADERS, rows }, sections };
}
