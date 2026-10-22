import { describe, expect, it } from "vitest";
import {
  ORACLE_DEPENDENT_COMMENT_SOURCE_SQL,
  ORACLE_DEPENDENT_INDEX_SOURCE_SQL,
  ORACLE_METADATA_SQL,
  ORACLE_OBJECT_SOURCE_SQL,
  ORACLE_SCHEMA_OBJECT_SQL,
  normalizeOracleMetadataRows,
  normalizeOracleObjectSource,
} from "../src/adapters/oracleAdapter";

describe("normalizeOracleMetadataRows", () => {
  it("collects Oracle triggers from all_triggers", () => {
    expect(ORACLE_SCHEMA_OBJECT_SQL).toContain("from all_triggers");
    expect(ORACLE_SCHEMA_OBJECT_SQL).toContain("trigger_name as object_name");
    expect(ORACLE_SCHEMA_OBJECT_SQL).toContain("'TRIGGER' as object_type");
    expect(ORACLE_SCHEMA_OBJECT_SQL).toContain("status as object_status");
  });

  it("classifies Oracle materialized views as view metadata", () => {
    expect(ORACLE_METADATA_SQL).toContain("left join all_mviews");
    expect(ORACLE_METADATA_SQL).toContain("m.mview_name is not null then 'VIEW'");
  });

  it("loads Oracle object DDL through DBMS_METADATA", () => {
    expect(ORACLE_OBJECT_SOURCE_SQL).toContain("DBMS_METADATA.GET_DDL");
    expect(ORACLE_OBJECT_SOURCE_SQL).toContain(":objectType");
    expect(ORACLE_OBJECT_SOURCE_SQL).toContain(":objectName");
    expect(ORACLE_OBJECT_SOURCE_SQL).toContain(":schemaName");
    expect(ORACLE_DEPENDENT_COMMENT_SOURCE_SQL).toContain("DBMS_METADATA.GET_DEPENDENT_DDL('COMMENT'");
    expect(ORACLE_DEPENDENT_INDEX_SOURCE_SQL).toContain("DBMS_METADATA.GET_DEPENDENT_DDL('INDEX'");
  });

  it("normalizes Oracle object source values returned as objects", async () => {
    await expect(
      normalizeOracleObjectSource({
        toString() {
          return "CREATE TABLE ORDERS (ID NUMBER)";
        },
      }),
    ).resolves.toBe("CREATE TABLE ORDERS (ID NUMBER)");
  });

  it("normalizes Oracle object source values returned as Lob-like objects", async () => {
    await expect(
      normalizeOracleObjectSource({
        async getData() {
          return "CREATE TABLE CUSTOMERS (ID NUMBER)";
        },
      }),
    ).resolves.toBe("CREATE TABLE CUSTOMERS (ID NUMBER)");
  });

  it("normalizes Oracle tables, row counts, and columns", () => {
    const metadata = normalizeOracleMetadataRows(
      "XEPDB1",
      [
        {
          owner: "APP",
          table_name: "CUSTOMERS",
          table_type: "TABLE",
          column_name: "ID",
          ordinal_position: 1,
          data_type: "NUMBER",
          data_default: "APP.ORDER_SEQ.NEXTVAL",
          nullable: "N",
          row_count: 0,
          table_comment: "Customer master",
          column_comment: "Customer id",
        },
        {
          owner: "APP",
          table_name: "CUSTOMERS",
          table_type: "TABLE",
          column_name: "EMAIL",
          ordinal_position: 2,
          data_type: "VARCHAR2",
          data_length: 320,
          char_length: 320,
          data_default: "'N/A'",
          nullable: "Y",
          row_count: 0,
          table_comment: "Customer master",
          column_comment: "Email address",
        },
        {
          owner: "APP",
          table_name: "CUSTOMER_MV",
          table_type: "VIEW",
          column_name: "CUSTOMER_ID",
          ordinal_position: 1,
          data_type: "NUMBER",
          nullable: "N",
          table_comment: "Customer materialized view",
          column_comment: "Customer id",
        },
      ],
      "Oracle Database 21c Express Edition Release 21.0.0.0.0 - Production",
      [],
      [],
      [],
      [
        { owner: "APP", object_name: "REFRESH_ORDERS", object_type: "PROCEDURE", object_status: "INVALID" },
        { owner: "APP", object_name: "ORDER_API", object_type: "PACKAGE" },
        { owner: "APP", object_name: "CUSTOMERS_AUDIT_TRG", object_type: "TRIGGER" },
        { owner: "APP", object_name: "ORDER_SEQ", object_type: "SEQUENCE" },
      ],
    );

    expect(metadata.catalog).toEqual({ id: "catalog:XEPDB1", name: "XEPDB1" });
    expect(metadata.server).toEqual({
      adapterId: "oracle",
      displayName: "Oracle",
      version: "21c Express Edition Release 21.0.0.0.0",
    });
    expect(metadata.schemas).toEqual([{ id: "schema:APP", catalogId: "catalog:XEPDB1", name: "APP" }]);
    expect(metadata.objects).toEqual([
      {
        id: "table:APP.CUSTOMERS",
        schemaId: "schema:APP",
        name: "CUSTOMERS",
        kind: "table",
        searchText: "APP CUSTOMERS Customer master",
        rowCount: 0,
        comment: "Customer master",
      },
      {
        id: "table:APP.CUSTOMER_MV",
        schemaId: "schema:APP",
        name: "CUSTOMER_MV",
        kind: "view",
        searchText: "APP CUSTOMER_MV Customer materialized view",
        comment: "Customer materialized view",
      },
      {
        id: "procedure:APP.REFRESH_ORDERS",
        schemaId: "schema:APP",
        name: "REFRESH_ORDERS",
        kind: "procedure",
        objectStatus: "invalid",
        searchText: "APP REFRESH_ORDERS",
      },
      {
        id: "package:APP.ORDER_API",
        schemaId: "schema:APP",
        name: "ORDER_API",
        kind: "package",
        searchText: "APP ORDER_API",
      },
      {
        id: "trigger:APP.CUSTOMERS_AUDIT_TRG",
        schemaId: "schema:APP",
        name: "CUSTOMERS_AUDIT_TRG",
        kind: "trigger",
        searchText: "APP CUSTOMERS_AUDIT_TRG",
      },
      {
        id: "sequence:APP.ORDER_SEQ",
        schemaId: "schema:APP",
        name: "ORDER_SEQ",
        kind: "sequence",
        searchText: "APP ORDER_SEQ",
      },
    ]);
    expect(metadata.columns).toEqual([
      expect.objectContaining({
        id: "column:APP.CUSTOMERS.ID",
        tableId: "table:APP.CUSTOMERS",
        dataType: "NUMBER",
        nullable: false,
        defaultValue: "APP.ORDER_SEQ.NEXTVAL",
        comment: "Customer id",
      }),
      expect.objectContaining({
        id: "column:APP.CUSTOMERS.EMAIL",
        tableId: "table:APP.CUSTOMERS",
        dataType: "VARCHAR2(320)",
        nullable: true,
        defaultValue: "'N/A'",
        comment: "Email address",
      }),
      expect.objectContaining({
        id: "column:APP.CUSTOMER_MV.CUSTOMER_ID",
        tableId: "table:APP.CUSTOMER_MV",
        dataType: "NUMBER",
        nullable: false,
        comment: "Customer id",
      }),
    ]);
  });

  it("normalizes Oracle foreign keys into ERD relationships", () => {
    const metadata = normalizeOracleMetadataRows(
      "XEPDB1",
      [
        {
          owner: "APP",
          table_name: "ORDERS",
          table_type: "TABLE",
          column_name: "CUSTOMER_ID",
          ordinal_position: 1,
          data_type: "NUMBER",
          nullable: "N",
          row_count: 12,
        },
        {
          owner: "APP",
          table_name: "CUSTOMERS",
          table_type: "TABLE",
          column_name: "ID",
          ordinal_position: 1,
          data_type: "NUMBER",
          nullable: "N",
          row_count: 3,
        },
      ],
      undefined,
      [
        {
          owner: "APP",
          constraint_name: "ORDERS_CUSTOMER_FK",
          source_owner: "APP",
          source_table_name: "ORDERS",
          source_column_name: "CUSTOMER_ID",
          target_owner: "APP",
          target_table_name: "CUSTOMERS",
          target_column_name: "ID",
          ordinal_position: 1,
        },
      ],
      [
        {
          owner: "APP",
          constraint_name: "CUSTOMERS_PK",
          table_owner: "APP",
          table_name: "CUSTOMERS",
          column_name: "ID",
          ordinal_position: 1,
        },
      ],
      [
        {
          owner: "APP",
          index_name: "ORDERS_CUSTOMER_IDX",
          table_owner: "APP",
          table_name: "ORDERS",
          column_name: "CUSTOMER_ID",
          uniqueness: "NONUNIQUE",
          ordinal_position: 1,
        },
      ],
    );

    expect(metadata.primaryKeys).toEqual([
      {
        id: "pk:APP.CUSTOMERS_PK",
        tableId: "table:APP.CUSTOMERS",
        columnIds: ["column:APP.CUSTOMERS.ID"],
        name: "CUSTOMERS_PK",
      },
    ]);
    expect(metadata.foreignKeys).toEqual([
      {
        id: "fk:APP.ORDERS_CUSTOMER_FK",
        name: "ORDERS_CUSTOMER_FK",
        sourceTableId: "table:APP.ORDERS",
        sourceColumnIds: ["column:APP.ORDERS.CUSTOMER_ID"],
        targetTableId: "table:APP.CUSTOMERS",
        targetColumnIds: ["column:APP.CUSTOMERS.ID"],
      },
    ]);
    expect(metadata.indexes).toEqual([
      {
        id: "idx:APP.ORDERS_CUSTOMER_IDX",
        tableId: "table:APP.ORDERS",
        name: "ORDERS_CUSTOMER_IDX",
        unique: false,
        columnIds: ["column:APP.ORDERS.CUSTOMER_ID"],
      },
    ]);
  });

  it("selects last_analyzed alongside num_rows", () => {
    expect(ORACLE_METADATA_SQL).toContain("t.num_rows as row_count");
    expect(ORACLE_METADATA_SQL).toContain("t.last_analyzed");
  });

  it("maps NUM_ROWS null to unknown and keeps 0 as a known estimate", () => {
    const base = {
      owner: "APP",
      table_type: "TABLE" as "TABLE" | "VIEW",
      column_name: "ID",
      ordinal_position: 1,
      data_type: "NUMBER",
      nullable: "N" as const,
    };
    const metadata = normalizeOracleMetadataRows("XEPDB1", [
      { ...base, table_name: "NEVER_ANALYZED", row_count: null, last_analyzed: null },
      { ...base, table_name: "EMPTY", row_count: 0, last_analyzed: new Date("2026-10-01T03:04:05.000Z") },
      { ...base, table_name: "FULL", row_count: "1200", last_analyzed: "2026-09-30T00:00:00.000Z" },
      { ...base, table_name: "A_VIEW", table_type: "VIEW", row_count: 5, last_analyzed: new Date("2026-10-01T00:00:00.000Z") },
    ]);
    const byName = Object.fromEntries(metadata.objects.map((object) => [object.name, object]));

    expect(byName.NEVER_ANALYZED).not.toHaveProperty("rowCount");
    expect(byName.NEVER_ANALYZED).not.toHaveProperty("rowCountAnalyzedAt");
    expect(byName.EMPTY).toMatchObject({ rowCount: 0, rowCountAnalyzedAt: "2026-10-01T03:04:05.000Z" });
    expect(byName.FULL).toMatchObject({ rowCount: 1200, rowCountAnalyzedAt: "2026-09-30T00:00:00.000Z" });
    expect(byName.A_VIEW).not.toHaveProperty("rowCount");
    expect(byName.A_VIEW).not.toHaveProperty("rowCountAnalyzedAt");
  });
});
