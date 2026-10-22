import { describe, expect, it } from "vitest";
import { ConnectionFailedError, DriverErrorRules, PermissionDeniedError, QueryFailedError, classifyDriverError } from "@gptdba/core";
import { MARIADB_ERROR_RULES } from "../src/mariadbAdapter";
import { ORACLE_ERROR_RULES } from "../src/oracleAdapter";
import { POSTGRES_ERROR_RULES } from "../src/postgresAdapter";

const objectRef = { schemaName: "s", objectName: "o", objectKind: "table" } as const;
const err = (extra: Record<string, unknown>, message = "driver text 'u'@'10.0.0.1'") => Object.assign(new Error(message), extra);
const classify = (adapterId: string, rules: DriverErrorRules, cause: unknown) =>
  classifyDriverError(cause, { adapterId, rules, operation: "source", objectRef });

describe("MariaDB rules", () => {
  it.each([
    [1142, "ER_TABLEACCESS_DENIED_ERROR"],
    [1143, "ER_COLUMNACCESS_DENIED_ERROR"],
    [1044, "ER_DBACCESS_DENIED_ERROR"],
    [1227, "ER_SPECIFIC_ACCESS_DENIED_ERROR"],
    [1370, "ER_PROCACCESS_DENIED_ERROR"],
  ])("errno %i is PERMISSION_DENIED", (errno, code) => {
    for (const cause of [err({ errno, code }), err({ errno }), err({ code })]) {
      expect(classify("mariadb", MARIADB_ERROR_RULES, cause)).toMatchObject({ code: "PERMISSION_DENIED", operation: "source", objectRef });
    }
    expect(classify("mariadb", MARIADB_ERROR_RULES, err({ errno, code }))).toMatchObject({ causeCode: code });
  });

  it("1045 is an authentication failure, 1146 a query failure", () => {
    expect(classify("mariadb", MARIADB_ERROR_RULES, err({ errno: 1045, code: "ER_ACCESS_DENIED_ERROR" }))).toMatchObject({
      code: "CONNECTION_FAILED",
      messageKey: "errors.authenticationFailed",
    });
    expect(classify("mariadb", MARIADB_ERROR_RULES, err({ errno: 1146, code: "ER_NO_SUCH_TABLE" }))).toBeInstanceOf(QueryFailedError);
  });
});

describe("PostgreSQL rules", () => {
  it("42501 is PERMISSION_DENIED; 28P01 and 28000 are authentication; 42P01 is a query failure", () => {
    expect(classify("postgres", POSTGRES_ERROR_RULES, err({ code: "42501" }))).toMatchObject({ code: "PERMISSION_DENIED", causeCode: "42501" });
    expect(classify("postgres", POSTGRES_ERROR_RULES, err({ code: "28P01" }))).toBeInstanceOf(ConnectionFailedError);
    expect(classify("postgres", POSTGRES_ERROR_RULES, err({ code: "28000" }))).toBeInstanceOf(ConnectionFailedError);
    expect(classify("postgres", POSTGRES_ERROR_RULES, err({ code: "42P01" }))).toBeInstanceOf(QueryFailedError);
  });
});

describe("Oracle rules", () => {
  it("ORA-01031 and ORA-01039 are PERMISSION_DENIED (by code, errorNum or message)", () => {
    for (const cause of [
      err({ code: "ORA-01031" }, "ORA-01031: insufficient privileges"),
      err({ errorNum: 1031 }, "ORA-01031: insufficient privileges"),
      err({}, "ORA-01039: insufficient privileges on underlying objects of the view"),
    ]) {
      const result = classify("oracle", ORACLE_ERROR_RULES, cause) as PermissionDeniedError;
      expect(result.code).toBe("PERMISSION_DENIED");
      expect(result.mayBeMissing).toBeFalsy();
    }
    expect(classify("oracle", ORACLE_ERROR_RULES, err({ errorNum: 1031 }, "ORA-01031: x"))).toMatchObject({ causeCode: "ORA-01031" });
  });

  it("ORA-31603 is PERMISSION_DENIED flagged mayBeMissing; ORA-00942 stays QUERY_FAILED; ORA-01017 is authentication", () => {
    expect(classify("oracle", ORACLE_ERROR_RULES, err({ errorNum: 31603 }, 'ORA-31603: object "X" not found'))).toMatchObject({
      code: "PERMISSION_DENIED",
      mayBeMissing: true,
      causeCode: "ORA-31603",
    });
    expect(classify("oracle", ORACLE_ERROR_RULES, err({ code: "ORA-00942" }, "ORA-00942: x"))).toBeInstanceOf(QueryFailedError);
    expect(classify("oracle", ORACLE_ERROR_RULES, err({ code: "ORA-01017" }, "ORA-01017: x"))).toBeInstanceOf(ConnectionFailedError);
  });
});
