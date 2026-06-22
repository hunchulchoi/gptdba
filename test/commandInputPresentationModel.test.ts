import { describe, expect, it } from "vitest";
import { createFallbackLocalizer } from "../src/core/i18n";
import {
  createDatabaseProfileSelectionPresentationModel,
  createSemanticRelationPresentationModel,
} from "../src/core/commandInputPresentationModel";

describe("commandInputPresentationModel", () => {
  it("builds platform-neutral database profile selector model", () => {
    const model = createDatabaseProfileSelectionPresentationModel([
      {
        id: "profile-1",
        name: "Main Postgres",
        adapterId: "postgres",
        host: "localhost",
        port: 5432,
        database: "app",
        username: "app",
        active: true,
      },
      {
        id: "profile-2",
        name: "Analytics Postgres",
        adapterId: "postgres",
        host: "analytics.local",
        port: 5432,
        database: "analytics",
        username: "analyst",
        active: false,
      },
    ]);

    expect(model.title).toBe("Select the active database profile");
    expect(model.options).toHaveLength(2);
    expect(model.options[0]).toMatchObject({
      profileId: "profile-1",
      label: "Main Postgres",
      description: "Active",
      detail: "app@localhost:5432/app",
      selected: true,
    });
    expect(model.options[1]).toMatchObject({
      profileId: "profile-2",
      label: "Analytics Postgres",
      description: "analytics.local:5432/analytics",
      selected: false,
    });
    expect(model.emptyStateMessage).toContain("Add Database Profile");
  });

  it("builds platform-neutral semantic relation form model", () => {
    const model = createSemanticRelationPresentationModel("table:orders");

    expect(model.title).toBe("Add Semantic Relation");
    expect(model.fields.sourceTableId.value).toBe("table:orders");
    expect(model.fields.sourceColumnId.placeholder).toBe("column:orders.customer_id");
    expect(model.fields.targetTableId.placeholder).toBe("table:customers");
    expect(model.fields.targetColumnId.placeholder).toBe("column:customers.id");
    expect(model.fields.label.value).toBe("");
    expect(model.actions.submit).toBe("Save Relation");
  });

  it("localizes selector and semantic relation static strings", () => {
    const localizer = createFallbackLocalizer({
      "profiles.select.title": "활성 데이터베이스 프로필 선택",
      "profiles.select.empty": "아직 데이터베이스 프로필이 없습니다. 먼저 GPTDBA: 데이터베이스 프로필 추가를 실행하세요.",
      "profiles.select.active": "활성",
      "semanticRelation.title": "시맨틱 관계 추가",
      "semanticRelation.sourceTableId.label": "소스 테이블 ID",
      "semanticRelation.sourceColumnId.label": "선택 소스 컬럼 ID",
      "semanticRelation.targetTableId.label": "대상 테이블 ID",
      "semanticRelation.targetColumnId.label": "선택 대상 컬럼 ID",
      "semanticRelation.label.label": "라벨",
      "semanticRelation.note.label": "선택 메모",
      "semanticRelation.actions.submit": "관계 저장",
      "semanticRelation.actions.cancel": "취소",
    });

    const selector = createDatabaseProfileSelectionPresentationModel(
      [
        {
          id: "profile-1",
          name: "Main Postgres",
          adapterId: "postgres",
          host: "localhost",
          port: 5432,
          database: "app",
          username: "app",
          active: true,
        },
      ],
      localizer,
    );
    const relation = createSemanticRelationPresentationModel("table:orders", localizer);

    expect(selector.title).toBe("활성 데이터베이스 프로필 선택");
    expect(selector.emptyStateMessage).toContain("데이터베이스 프로필 추가");
    expect(selector.options[0]).toMatchObject({
      label: "Main Postgres",
      description: "활성",
      detail: "app@localhost:5432/app",
    });
    expect(relation.title).toBe("시맨틱 관계 추가");
    expect(relation.fields.sourceTableId).toMatchObject({
      label: "소스 테이블 ID",
      value: "table:orders",
    });
    expect(relation.actions.cancel).toBe("취소");
  });
});
