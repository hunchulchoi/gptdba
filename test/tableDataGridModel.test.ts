import { describe, expect, it } from "vitest";
import {
  createTableDataGridColumns,
  createTableDataGridCellTheme,
  createTableDataGridMetadata,
  createTableDataGridPalette,
  createTableDataGridTheme,
  formatTableDataGridDateValue,
  formatTableDataGridNumberValue,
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

  it("resolves VS Code theme tokens to canvas-safe colors", () => {
    const theme = createTableDataGridTheme((name) => {
      return {
        "--vscode-editor-background": "rgb(30, 30, 30)",
        "--vscode-editor-foreground": "rgb(212, 212, 212)",
        "--vscode-panel-border": "rgb(60, 60, 60)",
      }[name];
    });

    expect(theme).toMatchObject({
      bgCell: "rgb(30, 30, 30)",
      textDark: "rgb(212, 212, 212)",
      textMedium: "rgb(212, 212, 212)",
      textHeader: "rgb(212, 212, 212)",
      borderColor: "rgb(60, 60, 60)",
    });
    expect(Object.values(theme)).not.toContain("var(--vscode-editor-background)");
  });

  it("uses strong resolved colors for row numbers and typed cells", () => {
    const palette = createTableDataGridPalette((name) => {
      return {
        "--vscode-editor-foreground": "rgb(212, 212, 212)",
        "--vscode-descriptionForeground": "rgb(120, 120, 120)",
        "--vscode-charts-blue": "rgb(55, 148, 255)",
        "--vscode-charts-green": "rgb(137, 209, 133)",
      }[name];
    });

    expect(palette.foreground).toBe("rgb(212, 212, 212)");
    expect(palette.subtleForeground).toBe("rgb(212, 212, 212)");
    expect(createTableDataGridCellTheme("rowNumber", palette)).toMatchObject({
      textDark: "rgb(212, 212, 212)",
      textHeader: "rgb(212, 212, 212)",
    });
    expect(createTableDataGridCellTheme("number", palette)).toMatchObject({
      textDark: "rgb(55, 148, 255)",
    });
    expect(JSON.stringify(createTableDataGridCellTheme("date", palette))).not.toContain("var(");
  });
});
