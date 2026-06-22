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

export interface TableDataGridPalette {
  foreground: string;
  subtleForeground: string;
  numberForeground: string;
  dateForeground: string;
}

export function createTableDataGridPalette(readToken: (name: string) => string | undefined): TableDataGridPalette {
  const foreground = colorToken(readToken, "--vscode-editor-foreground", "#f2f2f2");
  return {
    foreground,
    subtleForeground: foreground,
    numberForeground: colorToken(readToken, "--vscode-charts-blue", "#4fc1ff"),
    dateForeground: colorToken(readToken, "--vscode-charts-green", "#89d185"),
  };
}

export function createTableDataGridCellTheme(
  kind: TableDataGridColumnKind | undefined,
  palette: TableDataGridPalette,
) {
  if (kind === "rowNumber") {
    return { textDark: palette.subtleForeground, textHeader: palette.subtleForeground };
  }
  if (kind === "number") {
    return { textDark: palette.numberForeground, textHeader: palette.numberForeground };
  }
  if (kind === "date") {
    return { textDark: palette.dateForeground, textHeader: palette.dateForeground };
  }
  return undefined;
}

export function createTableDataGridTheme(readToken: (name: string) => string | undefined) {
  const editorBackground = colorToken(readToken, "--vscode-editor-background", "#1e1e1e");
  const editorForeground = colorToken(readToken, "--vscode-editor-foreground", "#d4d4d4");
  const widgetBackground = colorToken(readToken, "--vscode-editorWidget-background", editorBackground);
  const sideBarBackground = colorToken(readToken, "--vscode-sideBar-background", editorBackground);
  const focusBorder = colorToken(readToken, "--vscode-focusBorder", "#007fd4");
  const panelBorder = colorToken(readToken, "--vscode-panel-border", "#3c3c3c");
  const focusBackground = colorToken(readToken, "--vscode-list-focusBackground", "#094771");
  const hoverBackground = colorToken(readToken, "--vscode-list-hoverBackground", "#2a2d2e");
  const descriptionForeground = colorToken(readToken, "--vscode-descriptionForeground", "#9d9d9d");

  return {
    accentColor: focusBorder,
    accentFg: editorForeground,
    accentLight: focusBackground,
    bgCell: editorBackground,
    bgCellMedium: sideBarBackground,
    bgHeader: widgetBackground,
    bgHeaderHasFocus: focusBackground,
    bgHeaderHovered: hoverBackground,
    borderColor: panelBorder,
    drilldownBorder: focusBorder,
    horizontalBorderColor: panelBorder,
    textDark: editorForeground,
    textMedium: editorForeground,
    textLight: descriptionForeground,
    textHeader: editorForeground,
    textHeaderSelected: editorForeground,
  };
}

function colorToken(readToken: (name: string) => string | undefined, name: string, fallback: string): string {
  const value = readToken(name)?.trim();
  return value && !value.startsWith("var(") ? value : fallback;
}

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
