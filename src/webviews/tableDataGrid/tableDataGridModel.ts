export type TableDataGridColumnKind = "rowNumber" | "text" | "number" | "date";

export interface TableDataGridColumn {
  id: string;
  title: string;
  kind: TableDataGridColumnKind;
  width: number;
  comment: string;
  dataType: string;
}

export interface TableDataGridColumnMetadata {
  comment: string;
  dataType: string;
}

export type TableDataGridMetadata = Record<string, TableDataGridColumnMetadata>;

export const TABLE_DATA_GRID_THEME = {
  accentColor: "var(--vscode-focusBorder)",
  accentFg: "var(--vscode-editor-foreground)",
  accentLight: "color-mix(in srgb, var(--vscode-focusBorder) 22%, transparent)",
  bgCell: "var(--vscode-editor-background)",
  bgCellMedium: "var(--vscode-sideBar-background, var(--vscode-editor-background))",
  bgHeader: "var(--vscode-editorWidget-background, var(--vscode-editor-background))",
  bgHeaderHasFocus: "var(--vscode-list-focusBackground)",
  bgHeaderHovered: "var(--vscode-list-hoverBackground)",
  borderColor: "var(--vscode-panel-border)",
  drilldownBorder: "var(--vscode-focusBorder)",
  horizontalBorderColor: "var(--vscode-panel-border)",
  textDark: "var(--vscode-editor-foreground)",
  textMedium: "var(--vscode-editor-foreground)",
  textLight: "var(--vscode-descriptionForeground)",
  textHeader: "var(--vscode-editor-foreground)",
  textHeaderSelected: "var(--vscode-editor-foreground)",
};

export function createTableDataGridColumns(
  columns: string[],
  commentsByColumn: Record<string, string>,
  typesByColumn: Record<string, string>,
): TableDataGridColumn[] {
  return [
    {
      id: "__row_number__",
      title: "#",
      kind: "rowNumber",
      width: 64,
      comment: "",
      dataType: "",
    },
    ...columns.map((column) => {
      const dataType = typesByColumn[column] ?? "";
      return {
        id: column,
        title: column,
        kind: tableDataGridColumnKind(dataType),
        width: Math.max(120, Math.min(260, column.length * 10 + 48)),
        comment: commentsByColumn[column] ?? "",
        dataType,
      };
    }),
  ];
}

export function createTableDataGridMetadata(
  columns: string[],
  commentEntries: Array<[string, string]>,
  typeEntries: Array<[string, string]>,
): TableDataGridMetadata {
  const comments = new Map(commentEntries);
  const types = new Map(typeEntries);
  return Object.fromEntries(columns.map((column) => {
    const normalized = column.toLowerCase();
    return [
      column,
      {
        comment: comments.get(column) ?? comments.get(normalized) ?? "",
        dataType: types.get(column) ?? types.get(normalized) ?? "",
      },
    ];
  }));
}

export function tableDataGridColumnKind(dataType: string): TableDataGridColumnKind {
  if (isTableDataGridNumberType(dataType)) {
    return "number";
  }
  if (isTableDataGridDateType(dataType)) {
    return "date";
  }
  return "text";
}

export function formatTableDataGridNumberValue(value: unknown): string {
  if (value == null) {
    return "";
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? new Intl.NumberFormat(undefined, { maximumFractionDigits: 20 }).format(value) : String(value);
  }
  const text = String(value).trim();
  const numericText = text.replace(/,/g, "");
  if (!/^[-+]?\d+(\.\d+)?$/.test(numericText)) {
    return text;
  }
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 20 }).format(Number(numericText));
}

export function formatTableDataGridDateValue(value: unknown): string {
  if (value == null || value === "") {
    return "";
  }
  const text = String(value).trim();
  const normalized = text.replace("T", " ").replace(/\.\d{3,}(?=\s|Z|[+-]\d{2}:?\d{2}|$)/, "");
  const match = normalized.match(/^(\d{4})-(\d{2})-(\d{2})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!match) {
    return text;
  }
  const dateText = `${match[1]}-${match[2]}-${match[3]}`;
  const timeText = match[4] ? `${match[4]}:${match[5]}:${match[6] || "00"}` : "";
  return timeText && timeText !== "00:00:00" ? `${dateText} ${timeText}` : dateText;
}

function isTableDataGridNumberType(dataType: string): boolean {
  return /\b(number|numeric|decimal|dec|integer|int|bigint|smallint|float|double|real|binary_float|binary_double)\b/i.test(dataType);
}

function isTableDataGridDateType(dataType: string): boolean {
  return /\b(date|datetime|timestamp|time)\b/i.test(dataType);
}
