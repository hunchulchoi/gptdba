import { AdapterScenario } from "@gptdba/core/testing";
import {
  ORACLE_DEPENDENCY_SQL,
  ORACLE_DEPENDENT_COMMENT_SOURCE_SQL,
  ORACLE_DEPENDENT_INDEX_SOURCE_SQL,
  ORACLE_METADATA_SQL,
  ORACLE_OBJECT_SOURCE_SQL,
  ORACLE_SCHEMA_OBJECT_SQL,
  OracleConnection,
  OracleDriver,
} from "../../src/oracleAdapter";

export const ORACLE_PASSWORD = "ora-s3cr3t-pw";

const col = (table: string, column: string, id: number, type = "NUMBER", tableType = "TABLE", nullable = "N") => ({
  OWNER: "APP",
  TABLE_NAME: table,
  TABLE_TYPE: tableType,
  COLUMN_NAME: column,
  ORDINAL_POSITION: id,
  DATA_TYPE: type,
  NULLABLE: nullable,
});

const ROWS: [(sql: string) => boolean, unknown[]][] = [
  [(sql) => sql === ORACLE_METADATA_SQL, [col("CUSTOMERS", "ID", 1), col("ORDERS", "ID", 1), col("ORDERS", "CUSTOMER_ID", 2), col("ORDER_SUMMARY", "ORDER_ID", 1, "NUMBER", "VIEW", "Y")]],
  [(sql) => sql.includes("v$version"), [{ BANNER_FULL: "Oracle Database 19c Enterprise Edition Release 19.0.0.0.0 - Production\nVersion 19.3.0.0.0" }]],
  [
    (sql) => sql.includes("constraint_type = 'R'"),
    [
      {
        OWNER: "APP",
        CONSTRAINT_NAME: "ORDERS_CUSTOMER_FK",
        SOURCE_OWNER: "APP",
        SOURCE_TABLE_NAME: "ORDERS",
        SOURCE_COLUMN_NAME: "CUSTOMER_ID",
        TARGET_OWNER: "APP",
        TARGET_TABLE_NAME: "CUSTOMERS",
        TARGET_COLUMN_NAME: "ID",
        ORDINAL_POSITION: 1,
      },
    ],
  ],
  [
    (sql) => sql.includes("constraint_type = 'P'"),
    [
      { OWNER: "APP", CONSTRAINT_NAME: "CUSTOMERS_PK", TABLE_OWNER: "APP", TABLE_NAME: "CUSTOMERS", COLUMN_NAME: "ID", ORDINAL_POSITION: 1 },
      { OWNER: "APP", CONSTRAINT_NAME: "ORDERS_PK", TABLE_OWNER: "APP", TABLE_NAME: "ORDERS", COLUMN_NAME: "ID", ORDINAL_POSITION: 1 },
    ],
  ],
  [
    (sql) => sql.includes("from all_indexes"),
    [{ OWNER: "APP", INDEX_NAME: "ORDERS_CUSTOMER_IX", TABLE_OWNER: "APP", TABLE_NAME: "ORDERS", COLUMN_NAME: "CUSTOMER_ID", UNIQUENESS: "NONUNIQUE", ORDINAL_POSITION: 1 }],
  ],
  [
    (sql) => sql === ORACLE_SCHEMA_OBJECT_SQL,
    [
      { OWNER: "APP", OBJECT_NAME: "REFRESH_ORDERS", OBJECT_TYPE: "PROCEDURE", OBJECT_STATUS: "VALID" },
      { OWNER: "APP", OBJECT_NAME: "ORDERS_PKG", OBJECT_TYPE: "PACKAGE", OBJECT_STATUS: "VALID" },
      { OWNER: "APP", OBJECT_NAME: "ORDER_SEQ", OBJECT_TYPE: "SEQUENCE", OBJECT_STATUS: "VALID" },
      { OWNER: "APP", OBJECT_NAME: "ORDERS_TRG", OBJECT_TYPE: "TRIGGER", OBJECT_STATUS: "VALID" },
    ],
  ],
  [
    (sql) => sql === ORACLE_DEPENDENCY_SQL,
    [
      { OWNER: "APP", NAME: "ORDER_SUMMARY", TYPE: "VIEW", REFERENCED_OWNER: "APP", REFERENCED_NAME: "ORDERS", REFERENCED_TYPE: "TABLE" },
      { OWNER: "APP", NAME: "ORDERS_TRG", TYPE: "TRIGGER", REFERENCED_OWNER: "APP", REFERENCED_NAME: "ORDERS", REFERENCED_TYPE: "TABLE" },
    ],
  ],
  [(sql) => sql === ORACLE_OBJECT_SOURCE_SQL, [{ SOURCE: "CREATE TABLE APP.ORDERS (ID NUMBER)" }]],
  [(sql) => sql === ORACLE_DEPENDENT_COMMENT_SOURCE_SQL || sql === ORACLE_DEPENDENT_INDEX_SOURCE_SQL, [{ SOURCE: "" }]],
  [(sql) => sql.startsWith("select 1 from dual"), [{ 1: 1 }]],
];

export class FakeOracleConnection implements OracleConnection {
  static instances: FakeOracleConnection[] = [];
  statements: { sql: string; binds?: unknown }[] = [];
  closed = 0;
  broken = 0;

  constructor(private readonly scenario: AdapterScenario = "ok") {
    FakeOracleConnection.instances.push(this);
  }

  async execute<T>(sql: string, binds?: unknown): Promise<{ rows?: T[]; metaData?: { name: string }[] }> {
    this.statements.push({ sql, binds });
    if (this.scenario === "hangQuery") {
      return new Promise<never>(() => undefined);
    }
    if (this.scenario === "queryFails") {
      throw Object.assign(new Error(`ORA-00942: table or view does not exist (login ${ORACLE_PASSWORD})`), { code: "ORA-00942" });
    }
    if (this.scenario === "permissionDenied" && (sql.startsWith("select * from") || sql === ORACLE_OBJECT_SOURCE_SQL)) {
      throw Object.assign(new Error("ORA-01031: insufficient privileges (user app from 10.1.2.3)"), { errorNum: 1031 });
    }
    if (sql.startsWith("select * from")) {
      const limit = Number(/fetch first (\d+) rows only/.exec(sql)?.[1]);
      return { rows: Array.from({ length: Math.min(limit, 5) }, (_, i) => ({ ID: i + 1 })) as T[], metaData: [{ name: "ID" }] };
    }
    const match = ROWS.find(([matches]) => matches(sql));
    if (!match) {
      throw new Error(`FakeOracleConnection: unrouted SQL: ${sql.slice(0, 60)}`);
    }
    return { rows: match[1] as T[] };
  }

  async close(): Promise<void> {
    this.closed += 1;
  }

  async break(): Promise<void> {
    this.broken += 1;
  }
}

/** What the contract needs to see: connections that arrived and were never closed, and statements sent. */
export const oracleProbe = {
  reset() {
    FakeOracleConnection.instances = [];
  },
  openConnections: () => FakeOracleConnection.instances.filter((connection) => connection.closed === 0).length,
  statementsExecuted: () => FakeOracleConnection.instances.reduce((sum, connection) => sum + connection.statements.length, 0),
};

export function fakeOracleDriver(scenario: AdapterScenario): OracleDriver {
  return {
    OUT_FORMAT_OBJECT: 4002,
    async getConnection(config) {
      if (scenario === "lateConnect") {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return new FakeOracleConnection(scenario);
      }
      if (scenario === "hang") {
        return new Promise<OracleConnection>(() => undefined);
      }
      if (scenario === "unreachable") {
        throw Object.assign(new Error(`ORA-01017: invalid credential for ${config.user}/${config.password}@${config.connectString}`), {
          code: "ORA-01017",
        });
      }
      return new FakeOracleConnection(scenario);
    },
  };
}
