import { describe, expect, it } from "vitest";
import {
  createTableDataGridColumns,
  createTableDataGridMetadata,
  formatTableDataGridDateValue,
  formatTableDataGridNumberValue,
  TABLE_DATA_GRID_THEME,
} from "../src/webviews/tableDataGrid/tableDataGridModel";

describe("tableDataGridModel", () => {
  it("adds a row number column before preview columns", () => {
    const columns = createTableDataGridColumns(
      ["COMPANY_CD", "AMOUNT", "CREATED_AT"],
      {
        COMPANY_CD: "회사구분",
        AMOUNT: "금액",
        CREATED_AT: "생성일시",
      },
      {
        COMPANY_CD: "VARCHAR2(10)",
        AMOUNT: "NUMBER",
        CREATED_AT: "DATE",
      },
    );

    expect(columns.map((column) => column.title)).toEqual(["#", "COMPANY_CD", "AMOUNT", "CREATED_AT"]);
    expect(columns[0]).toMatchObject({ id: "__row_number__", kind: "rowNumber", width: 64 });
    expect(columns[2]).toMatchObject({ id: "AMOUNT", kind: "number", comment: "금액", dataType: "NUMBER" });
    expect(columns[3]).toMatchObject({ id: "CREATED_AT", kind: "date", comment: "생성일시", dataType: "DATE" });
  });

  it("formats typed number and date values for display", () => {
    expect(formatTableDataGridNumberValue("1234567")).toBe("1,234,567");
    expect(formatTableDataGridNumberValue("ABC")).toBe("ABC");
    expect(formatTableDataGridDateValue("2026-06-22T13:05:09.123Z")).toBe("2026-06-22 13:05:09");
    expect(formatTableDataGridDateValue("2026-06-22T00:00:00.000Z")).toBe("2026-06-22");
  });

  it("creates metadata from lower-case fallback keys", () => {
    const metadata = createTableDataGridMetadata(
      ["AMOUNT"],
      [["amount", "Amount comment"]],
      [["amount", "NUMBER(10)"]],
    );

    expect(metadata.AMOUNT).toEqual({ comment: "Amount comment", dataType: "NUMBER(10)" });
  });

  it("uses VS Code theme colors for grid cells and text", () => {
    expect(TABLE_DATA_GRID_THEME).toMatchObject({
      bgCell: "var(--vscode-editor-background)",
      bgHeader: "var(--vscode-editorWidget-background, var(--vscode-editor-background))",
      textDark: "var(--vscode-editor-foreground)",
      textMedium: "var(--vscode-editor-foreground)",
      textHeader: "var(--vscode-editor-foreground)",
      borderColor: "var(--vscode-panel-border)",
    });
  });
});
