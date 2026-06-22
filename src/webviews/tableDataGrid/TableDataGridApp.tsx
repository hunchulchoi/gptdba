import React, { useCallback, useEffect, useMemo, useState } from "react";
import DataEditor, {
  GridCell,
  GridCellKind,
  GridColumn,
  Item,
  Theme,
} from "@glideapps/glide-data-grid";
import {
  createTableDataGridColumns,
  createTableDataGridMetadata,
  createTableDataGridTheme,
  formatTableDataGridDateValue,
  formatTableDataGridNumberValue,
  TableDataGridColumn,
} from "./tableDataGridModel";

interface TableDataPreview {
  columns: string[];
  rows: unknown[][];
}

interface TableDataResultMessage {
  type?: string;
  preview?: TableDataPreview;
  error?: string;
}

interface TableDataGridMetadataInput {
  comments: Array<[string, string]>;
  types: Array<[string, string]>;
}

const rowNumberColumnId = "__row_number__";

export function TableDataGridApp({ metadata }: { metadata: TableDataGridMetadataInput }) {
  const [preview, setPreview] = useState<TableDataPreview>({ columns: [], rows: [] });

  useEffect(() => {
    function handleMessage(event: MessageEvent<TableDataResultMessage>) {
      if (event.data?.type !== "tableDataResult" || !event.data.preview) {
        return;
      }
      setPreview(event.data.preview);
    }

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  const columnMetadata = useMemo(
    () => createTableDataGridMetadata(preview.columns, metadata.comments, metadata.types),
    [metadata.comments, metadata.types, preview.columns],
  );
  const tableColumns = useMemo(
    () => createTableDataGridColumns(
      preview.columns,
      Object.fromEntries(Object.entries(columnMetadata).map(([column, value]) => [column, value.comment])),
      Object.fromEntries(Object.entries(columnMetadata).map(([column, value]) => [column, value.dataType])),
    ),
    [columnMetadata, preview.columns],
  );
  const gridColumns = useMemo<GridColumn[]>(
    () => tableColumns.map((column) => ({
      id: column.id,
      title: column.comment ? `${column.title}\n${column.comment}` : column.title,
      width: column.width,
    })),
    [tableColumns],
  );
  const gridTheme = useMemo(
    () =>
      createTableDataGridTheme((name) =>
        typeof window === "undefined"
          ? undefined
          : getComputedStyle(document.documentElement).getPropertyValue(name),
      ),
    [],
  );

  const getCellContent = useCallback((cell: Item): GridCell => {
    const [col, row] = cell;
    const column = tableColumns[col];
    if (!column || row < 0 || row >= preview.rows.length) {
      return textCell("");
    }
    if (column.id === rowNumberColumnId) {
      return textCell(String(row + 1), "right");
    }

    const sourceColumnIndex = preview.columns.indexOf(column.id);
    const value = sourceColumnIndex >= 0 ? preview.rows[row]?.[sourceColumnIndex] : "";
    return typedCell(value, column);
  }, [preview.columns, preview.rows, tableColumns]);

  if (preview.columns.length === 0) {
    return <div className="table-data-grid-empty">Load data to preview rows.</div>;
  }

  return (
    <DataEditor
      className="table-data-grid"
      columns={gridColumns}
      getCellContent={getCellContent}
      rows={preview.rows.length}
      theme={gridTheme}
      rowMarkers="none"
      freezeColumns={1}
      smoothScrollX
      smoothScrollY
      width="100%"
      height={520}
      getRowThemeOverride={() => undefined}
      getCellThemeOverride={(cell) => cellTheme(tableColumns[cell[0]])}
    />
  );
}

function typedCell(value: unknown, column: TableDataGridColumn): GridCell {
  if (column.kind === "number") {
    return textCell(formatTableDataGridNumberValue(value), "right");
  }
  if (column.kind === "date") {
    return textCell(formatTableDataGridDateValue(value), "left");
  }
  return textCell(value == null ? "" : String(value), "left");
}

function textCell(value: string, align: "left" | "right" = "left"): GridCell {
  return {
    kind: GridCellKind.Text,
    data: value,
    displayData: value,
    allowOverlay: true,
    readonly: true,
    themeOverride: {
      textDark: align === "right" ? "var(--vscode-charts-blue)" : undefined,
      textHeader: align === "right" ? "var(--vscode-charts-blue)" : undefined,
    },
  };
}

function cellTheme(column: TableDataGridColumn | undefined): Partial<Theme> | undefined {
  if (!column) {
    return undefined;
  }
  if (column.kind === "rowNumber") {
    return { textDark: "var(--vscode-descriptionForeground)", textHeader: "var(--vscode-descriptionForeground)" };
  }
  if (column.kind === "number") {
    return { textDark: "var(--vscode-charts-blue)", textHeader: "var(--vscode-charts-blue)" };
  }
  if (column.kind === "date") {
    return { textDark: "var(--vscode-charts-green)", textHeader: "var(--vscode-charts-green)" };
  }
  return undefined;
}
