import type { ColumnOverlayDto, ObjectOverlayDto } from "../api/contracts";
import { SENSITIVE_CATEGORY_LABELS } from "./sensitiveDetection";
import type { OverlayRelation } from "../ports/overlayRepository";
import type {
  ColumnMetadata,
  DependencyOrigin,
  ForeignKeyMetadata,
  IndexMetadata,
  ObjectDependencyMetadata,
  PrimaryKeyMetadata,
  SchemaMetadata,
  SchemaObjectKind,
  SchemaObjectMetadata,
} from "./types";

/**
 * GPTWEB-24 table definition export. `buildDefinitionDocument` turns already-read metadata into a format-neutral
 * document (cells are strings or numbers, never formulas); renderers (Markdown here, xlsx in the server) only lay it out.
 * Pure: no I/O, deterministic for a given input whatever the order of its arrays.
 */

export type DefinitionCell = string | number;

export interface DefinitionTable {
  headers: string[];
  rows: DefinitionCell[][];
}

export interface DefinitionListRow {
  cells: DefinitionCell[];
  /** Key of the section describing this object (tables and views); absent for other kinds. */
  sectionKey?: string;
}

export interface DefinitionSection {
  /** Anchor, `obj-<n>` where n is the list number. */
  key: string;
  /** `schema.name`, the original (unsanitized) heading. */
  title: string;
  head: [string, string][];
  columns: DefinitionTable;
  keys: DefinitionTable;
  /** Direct users of the object; absent when dependencies were not collected or there are none. */
  usedBy?: DefinitionTable;
}

export interface DefinitionDocument {
  title: string;
  cover: [string, string][];
  list: { headers: string[]; rows: DefinitionListRow[]; footnote?: string };
  sections: DefinitionSection[];
}

export interface DefinitionObjectRef {
  schemaName: string;
  name: string;
  kind: SchemaObjectKind;
}

export interface DefinitionExportInput {
  connectionName: string;
  databaseKind: string;
  collection: { id: string; startedAt: string; completedAt?: string };
  exportedBy: string;
  exportedAt: string;
  /** Human text of the scope ("연결 전체", ...). */
  scope: string;
  schemas: SchemaMetadata[];
  /** The objects to export (any kind). */
  objects: SchemaObjectMetadata[];
  /** Requested object ids that do not exist in the collection. */
  missingObjectCount: number;
  /** By object id. */
  columns: Record<string, ColumnMetadata[]>;
  primaryKeys: Record<string, PrimaryKeyMetadata[]>;
  foreignKeys: Record<string, ForeignKeyMetadata[]>;
  indexes: Record<string, IndexMetadata[]>;
  /** Names of objects/columns outside the export that keys and dependencies point at. Unknown ids fall back to the id. */
  references: { objects: Record<string, DefinitionObjectRef>; columns: Record<string, string> };
  /** Absent = the collection carries no dependency data. */
  dependencies?: { edges: ObjectDependencyMetadata[] };
  /** By object id / column id. */
  objectOverlays: Record<string, ObjectOverlayDto>;
  columnOverlays: Record<string, ColumnOverlayDto>;
  /** Team relations; only `virtual_fk` ones are used. */
  relations: OverlayRelation[];
}

const KIND_ORDER: SchemaObjectKind[] = ["table", "view", "procedure", "function", "package", "trigger", "sequence"];
const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const kindRank = (kind: string): number => {
  const rank = KIND_ORDER.indexOf(kind as SchemaObjectKind);
  return rank < 0 ? KIND_ORDER.length : rank;
};
/** The confirmed category in Korean; a dismissed decision shows nothing. A bare personalInfo flag reads as 기타. */
function sensitiveLabel(overlay: ColumnOverlayDto | undefined): string {
  if (overlay?.sensitive?.status === "confirmed") {
    return SENSITIVE_CATEGORY_LABELS[overlay.sensitive.category] ?? "기타";
  }
  return overlay?.sensitive === undefined && overlay?.personalInfo ? SENSITIVE_CATEGORY_LABELS.other : "";
}

const ORIGIN_LABEL: Record<DependencyOrigin, string> = { catalog: "카탈로그", parsed: "파싱 추정" };

export const LIST_HEADERS = ["번호", "스키마", "이름", "종류", "DB 주석", "팀 설명", "태그", "사용 상태", "추정 행 수", "링크"];
export const COLUMN_HEADERS = ["No", "열 이름", "데이터 타입", "NULL 허용", "기본값", "PK", "FK", "인덱스", "DB 주석", "팀 설명", "팀 메모", "민감정보", "암호화"];
export const KEY_HEADERS = ["종류", "이름", "열", "대상"];
export const USED_BY_HEADERS = ["종류", "스키마", "이름", "출처"];

export function buildDefinitionDocument(input: DefinitionExportInput): DefinitionDocument {
  const schemaNames = new Map(input.schemas.map((schema) => [schema.id, schema.name]));
  const schemaOf = (object: SchemaObjectMetadata): string => schemaNames.get(object.schemaId) ?? "";

  const objects = [...input.objects].sort(
    (a, b) => byCodePoint(schemaOf(a), schemaOf(b)) || kindRank(a.kind) - kindRank(b.kind) || byCodePoint(a.name, b.name) || byCodePoint(a.id, b.id),
  );

  const refs = new Map<string, DefinitionObjectRef>(Object.entries(input.references.objects));
  for (const object of objects) {
    refs.set(object.id, { schemaName: schemaOf(object), name: object.name, kind: object.kind });
  }
  const columnNames = new Map<string, string>(Object.entries(input.references.columns));
  for (const list of Object.values(input.columns)) {
    for (const column of list) {
      columnNames.set(column.id, column.name);
    }
  }
  const qualified = (objectId: string): string => {
    const ref = refs.get(objectId);
    return ref === undefined ? objectId : `${ref.schemaName}.${ref.name}`;
  };
  const columnName = (columnId: string): string => columnNames.get(columnId) ?? columnId;
  const columnList = (ids: string[]): string => ids.map(columnName).join(", ");

  const virtualFks = input.relations.filter((relation) => relation.relationType === "virtual_fk");
  const incoming = new Map<string, ObjectDependencyMetadata[]>();
  for (const edge of input.dependencies?.edges ?? []) {
    incoming.set(edge.targetObjectId, [...(incoming.get(edge.targetObjectId) ?? []), edge]);
  }

  const cover: [string, string][] = [
    ["연결 이름", input.connectionName],
    ["DB 종류", input.databaseKind],
    ["수집 시각", input.collection.completedAt ?? input.collection.startedAt],
    ["수집 id", input.collection.id],
    ["내보낸 사람", input.exportedBy],
    ["내보낸 시각", input.exportedAt],
    ["범위", input.scope],
  ];

  const rows: DefinitionListRow[] = [];
  const sections: DefinitionSection[] = [];
  objects.forEach((object, index) => {
    const number = index + 1;
    const overlay = input.objectOverlays[object.id];
    const tags = (overlay?.tags ?? []).join(", ");
    const relational = object.kind === "table" || object.kind === "view";
    const rowCount = relational ? (object as { rowCount?: number }).rowCount : undefined;
    const sectionKey = relational ? `obj-${number}` : undefined;
    const title = `${schemaOf(object)}.${object.name}`;
    rows.push({
      cells: [number, schemaOf(object), object.name, object.kind, object.comment ?? "", overlay?.comment ?? "", tags, overlay?.usageStatus ?? "", rowCount ?? "", sectionKey === undefined ? "" : title],
      ...(sectionKey === undefined ? {} : { sectionKey }),
    });
    if (sectionKey !== undefined) {
      sections.push(buildSection(object, sectionKey, title));
    }
  });

  function buildSection(object: SchemaObjectMetadata, key: string, title: string): DefinitionSection {
    const overlay = input.objectOverlays[object.id];
    const analyzedAt = (object as { rowCountAnalyzedAt?: string }).rowCountAnalyzedAt;
    const rowCount = (object as { rowCount?: number }).rowCount;
    const estimate = rowCount === undefined ? "" : `추정 ${rowCount}${analyzedAt === undefined ? "" : ` (통계 ${analyzedAt})`}`;
    const head: [string, string][] = [
      ["스키마.이름", title],
      ["종류", object.kind],
      ["DB 주석", object.comment ?? ""],
      ["팀 설명", overlay?.comment ?? ""],
      ["팀 메모", overlay?.note ?? ""],
      ["태그", (overlay?.tags ?? []).join(", ")],
      ["추정 행 수", estimate],
    ];

    const primary = input.primaryKeys[object.id] ?? [];
    // The repository returns an FK under both endpoints; only the owning (source) table lists it as its constraint.
    const foreign = (input.foreignKeys[object.id] ?? []).filter((fk) => fk.sourceTableId === object.id);
    const indexes = [...(input.indexes[object.id] ?? [])].sort((a, b) => byCodePoint(a.name, b.name) || byCodePoint(a.id, b.id));
    const virtual = virtualFks.filter((relation) => relation.sourceTableId === object.id).sort((a, b) => byCodePoint(a.label, b.label) || byCodePoint(a.id, b.id));
    const target = (tableId: string, columnIds: string[]): string => `${qualified(tableId)} (${columnList(columnIds)})`;

    const columns = [...(input.columns[object.id] ?? [])].sort((a, b) => a.ordinal - b.ordinal || byCodePoint(a.id, b.id));
    const columnRows: DefinitionCell[][] = columns.map((column) => {
      const pkPosition = primary.map((pk) => pk.columnIds.indexOf(column.id) + 1).find((position) => position > 0);
      const fks = [
        ...foreign.flatMap((fk) => fk.sourceColumnIds.flatMap((id, position) => (id === column.id ? [`→ ${qualified(fk.targetTableId)}.${columnName(fk.targetColumnIds[position] ?? "")}`] : []))),
        ...virtual.filter((relation) => relation.sourceColumnId === column.id).map((relation) => `→ ${qualified(relation.targetTableId)}${relation.targetColumnId === undefined ? "" : `.${columnName(relation.targetColumnId)}`} (가상)`),
      ];
      const inIndexes = indexes.filter((index) => index.columnIds.includes(column.id)).map((index) => (index.unique ? `${index.name} (UQ)` : index.name));
      const columnOverlay = input.columnOverlays[column.id];
      return [
        column.ordinal,
        column.name,
        column.dataType,
        column.nullable ? "Y" : "N",
        column.defaultValue ?? "",
        pkPosition ?? "",
        fks.join(", "),
        inIndexes.join(", "),
        column.comment ?? "",
        columnOverlay?.comment ?? "",
        columnOverlay?.note ?? "",
        sensitiveLabel(columnOverlay),
        columnOverlay?.encrypted ? "Y" : "",
      ];
    });

    const keyRows: DefinitionCell[][] = [
      ...primary.map((pk): DefinitionCell[] => ["PK", pk.name, columnList(pk.columnIds), ""]),
      ...foreign.map((fk): DefinitionCell[] => ["FK", fk.name, columnList(fk.sourceColumnIds), target(fk.targetTableId, fk.targetColumnIds)]),
      ...virtual.map((relation): DefinitionCell[] => [
        "가상 FK",
        relation.label,
        relation.sourceColumnId === undefined ? "" : columnName(relation.sourceColumnId),
        relation.targetColumnId === undefined ? qualified(relation.targetTableId) : target(relation.targetTableId, [relation.targetColumnId]),
      ]),
      ...indexes.map((index): DefinitionCell[] => [index.unique ? "유니크 인덱스" : "인덱스", index.name, columnList(index.columnIds), ""]),
    ];

    const users = (incoming.get(object.id) ?? [])
      .map((edge) => ({ edge, ref: refs.get(edge.sourceObjectId) }))
      .sort((a, b) =>
        kindRank(a.ref?.kind ?? "") - kindRank(b.ref?.kind ?? "") ||
        byCodePoint(a.ref?.schemaName ?? "", b.ref?.schemaName ?? "") ||
        byCodePoint(a.ref?.name ?? a.edge.sourceObjectId, b.ref?.name ?? b.edge.sourceObjectId) ||
        byCodePoint(a.edge.sourceObjectId, b.edge.sourceObjectId),
      )
      .map(({ edge, ref }): DefinitionCell[] => [ref?.kind ?? "", ref?.schemaName ?? "", ref?.name ?? edge.sourceObjectId, ORIGIN_LABEL[edge.origin]]);

    return {
      key,
      title,
      head,
      columns: { headers: COLUMN_HEADERS, rows: columnRows },
      keys: { headers: KEY_HEADERS, rows: keyRows },
      ...(users.length === 0 ? {} : { usedBy: { headers: USED_BY_HEADERS, rows: users } }),
    };
  }

  return {
    title: `${input.connectionName} 테이블 정의서`,
    cover,
    list: { headers: LIST_HEADERS, rows, ...(input.missingObjectCount > 0 ? { footnote: `찾을 수 없는 객체 ${input.missingObjectCount}개` } : {}) },
    sections,
  };
}

// ── Markdown ───────────────────────────────────────────────────────────────────────────────────────────────────

/** Table cell: HTML-significant characters are neutralized, `|` escaped, line breaks become `<br>`. */
function mdCell(value: DefinitionCell): string {
  return String(value)
    .replace(/\\/g, "\\\\") // backslashes first, so an existing `\` cannot cancel the `\|` below
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\|/g, "\\|")
    .replace(/\r\n|\r|\n/g, "<br>");
}

/** Text outside tables (headings): one line, HTML entities, and Markdown syntax characters backslash-escaped. */
const mdHeading = (value: string): string =>
  value
    .replace(/\r\n|\r|\n/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[\\`*_[\]#|~]/g, (char) => `\\${char}`);

const mdLinkText = (value: string): string => mdCell(value).replace(/[[\]]/g, (char) => `\\${char}`);

function mdTable(headers: string[], rows: string[][]): string {
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  return [line(headers.map(mdCell)), line(headers.map(() => "---")), ...rows.map(line)].join("\n");
}

const mdPlain = (table: DefinitionTable): string => (table.rows.length === 0 ? "_없음_" : mdTable(table.headers, table.rows.map((row) => row.map(mdCell))));

export function renderDefinitionMarkdown(doc: DefinitionDocument): string {
  const parts: string[] = [`# ${mdHeading(doc.title)}`];
  parts.push(mdTable(["항목", "값"], doc.cover.map(([label, value]) => [mdCell(label), mdCell(value)])));

  parts.push("## 객체 목록");
  const titles = new Map(doc.sections.map((section) => [section.key, section.title]));
  parts.push(
    doc.list.rows.length === 0
      ? "_없음_"
      : mdTable(
          doc.list.headers,
          doc.list.rows.map((row) =>
            row.cells.map((cell, position) => (position === row.cells.length - 1 && row.sectionKey !== undefined ? `[${mdLinkText(titles.get(row.sectionKey) ?? String(cell))}](#${row.sectionKey})` : mdCell(cell))),
          ),
        ),
  );
  if (doc.list.footnote !== undefined) {
    parts.push(mdCell(doc.list.footnote));
  }

  for (const section of doc.sections) {
    parts.push(`<a id="${section.key}"></a>\n\n## ${mdHeading(section.title)}`);
    parts.push(mdTable(["항목", "값"], section.head.map(([label, value]) => [mdCell(label), mdCell(value)])));
    parts.push(`### 열\n\n${mdPlain(section.columns)}`);
    parts.push(`### 키·인덱스\n\n${mdPlain(section.keys)}`);
    if (section.usedBy !== undefined) {
      parts.push(`### 이 객체를 사용하는 객체\n\n${mdPlain(section.usedBy)}`);
    }
  }
  return `${parts.join("\n\n")}\n`;
}
