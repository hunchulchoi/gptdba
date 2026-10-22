import { describe, expect, it } from "vitest";
import { createFallbackLocalizer } from "../src/core/i18n";
import {
  createImpactPresentationModel,
  createSearchPresentationModel,
  createSqlDraftPresentationModel,
} from "../src/core/resultPresentationModel";

describe("resultPresentationModel", () => {
  it("formats search results for plain text presentation", () => {
    const model = createSearchPresentationModel([
      {
        entityId: "table:orders",
        entityType: "table",
        label: "orders",
        score: 0.92,
        reason: "matches order amount",
      },
      {
        entityId: "column:orders.total_amount",
        entityType: "column",
        label: "total_amount",
        score: 0.81,
        reason: "matches amount",
      },
    ]);

    expect(model.title).toBe("Search Results");
    expect(model.lines).toEqual([
      "orders (table): matches order amount",
      "total_amount (column): matches amount",
    ]);
  });

  it("formats sql draft output for plain text presentation", () => {
    const model = createSqlDraftPresentationModel({
      sql: "select * from orders",
      explanation: "Draft generated from metadata",
      context: [
        {
          entityId: "table:orders",
          entityType: "table",
          label: "orders",
          score: 0.92,
          reason: "matches order amount",
        },
      ],
    });

    expect(model.title).toBe("SQL Draft");
    expect(model.body).toContain("select * from orders");
    expect(model.contextLines).toEqual(["orders (table): matches order amount"]);
  });

  it("formats impact analysis output for plain text presentation", () => {
    const model = createImpactPresentationModel([
      {
        tableId: "table:customers",
        tableName: "customers",
        score: 0.82,
        reasons: ["referenced by orders"],
      },
    ]);

    expect(model.title).toBe("Impact Analysis");
    expect(model.lines).toEqual(["customers: referenced by orders"]);
  });

  it("localizes result titles with an injected localizer", () => {
    const localizer = createFallbackLocalizer({
      "results.search.title": "검색 결과",
      "results.sqlDraft.title": "SQL 초안",
      "results.impact.title": "영향도 분석",
    });

    expect(createSearchPresentationModel([], localizer).title).toBe("검색 결과");
    expect(createSqlDraftPresentationModel({ sql: "", explanation: "", context: [] }, localizer).title).toBe(
      "SQL 초안",
    );
    expect(createImpactPresentationModel([], localizer).title).toBe("영향도 분석");
  });
});
