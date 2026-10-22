import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  ConnectionFailedError,
  DriverErrorRules,
  GptdbaError,
  PermissionDeniedError,
  QueryFailedError,
  classifyDriverError,
  getDiagnostic,
} from "../src/errors";

const objectRef = { schemaName: "mysql", objectName: "user", objectKind: "table" } as const;
const DRIVER_TEXT = "SHOW command denied to user 'oksung-demo'@'192.168.96.1' for table `mysql`.`user` (pw s3cr3t)";

function driverError(extra: Record<string, unknown>, message = DRIVER_TEXT): Error {
  return Object.assign(new Error(message), extra);
}

describe("PermissionDeniedError", () => {
  const error = new PermissionDeniedError("mariadb", "source", {
    objectRef,
    cause: driverError({ errno: 1142, code: "ER_TABLEACCESS_DENIED_ERROR" }),
    secrets: ["s3cr3t"],
  });

  it("is a GptdbaError with a stable code, a fixed safe message and an i18n key", () => {
    expect(error).toBeInstanceOf(GptdbaError);
    expect(error.code).toBe("PERMISSION_DENIED");
    expect(error.operation).toBe("source");
    expect(error.objectRef).toEqual(objectRef);
    expect(error.causeCode).toBe("ER_TABLEACCESS_DENIED_ERROR");
    expect(error.messageKey).toBe("errors.permissionDenied");
    expect(error.message).not.toMatch(/oksung|192\.168|denied to user|s3cr3t/);
  });

  it("keeps diagnostics outside the error object", () => {
    expect(JSON.stringify(error)).not.toMatch(/oksung|192\.168|denied to user|s3cr3t/);
    expect(JSON.parse(JSON.stringify(error))).toMatchObject({
      code: "PERMISSION_DENIED",
      message: error.message,
      messageKey: "errors.permissionDenied",
      operation: "source",
      objectRef,
    });
    expect(inspect(error, { showHidden: true })).not.toMatch(/denied to user|s3cr3t/);
    expect(Object.getOwnPropertyNames(error)).not.toContain("diagnostic");
    expect(getDiagnostic(error)).toContain("denied to user");
    expect(getDiagnostic(error)).not.toContain("s3cr3t");
  });
});

/** Rules a hypothetical adapter supplies; core knows nothing about it. */
const RULES: DriverErrorRules = {
  permission: ["P1", "AMBIG"],
  ambiguous: ["AMBIG"],
  auth: ["A1"],
  notFound: ["N1"],
};

describe("classifyDriverError with adapter-supplied rules", () => {
  const classify = (cause: unknown, phase?: "connect" | "query", rules: DriverErrorRules | null = RULES) =>
    classifyDriverError(cause, { adapterId: "fakedb", rules: rules ?? undefined, operation: "source", objectRef, secrets: ["s3cr3t"], phase });

  it("classifies by the rule lists and the default code extractor", () => {
    expect(classify(driverError({ code: "P1" }))).toMatchObject({ code: "PERMISSION_DENIED", operation: "source", objectRef, causeCode: "P1" });
    expect(classify(driverError({ code: "AMBIG" }))).toMatchObject({ code: "PERMISSION_DENIED", mayBeMissing: true });
    expect(classify(driverError({ code: "A1" }))).toMatchObject({ code: "CONNECTION_FAILED", messageKey: "errors.authenticationFailed" });
    expect(classify(driverError({ code: "N1" }))).toMatchObject({ code: "NOT_FOUND" });
    expect(classify(driverError({ code: "OTHER" }))).toBeInstanceOf(QueryFailedError);
  });

  it("uses the adapter's own code extractor", () => {
    const rules: DriverErrorRules = { ...RULES, extract: (error) => ({ keys: [`E${(error as { num?: number }).num}`], display: "E-custom" }) };
    expect(classify(driverError({ num: 7 }), "query", { ...rules, permission: ["E7"] })).toMatchObject({ code: "PERMISSION_DENIED", causeCode: "E-custom" });
  });

  it("connect phase: permission stays PERMISSION_DENIED (operation connect), everything else CONNECTION_FAILED", () => {
    const denied = classifyDriverError(driverError({ code: "P1" }), { adapterId: "fakedb", rules: RULES, operation: "connect", phase: "connect" });
    expect(denied).toMatchObject({ code: "PERMISSION_DENIED", operation: "connect" });
    expect(classify(driverError({ code: "ECONNREFUSED" }), "connect")).toBeInstanceOf(ConnectionFailedError);
  });

  it("without rules, or for non-driver errors, falls back to QUERY_FAILED (CONNECTION_FAILED while connecting)", () => {
    expect(classify(driverError({ code: "P1" }), "query", null)).toBeInstanceOf(QueryFailedError);
    expect(classify("boom")).toBeInstanceOf(QueryFailedError);
    expect(classify(new Error("x"), "connect")).toBeInstanceOf(ConnectionFailedError);
  });

  it("every classified error hides the driver text", () => {
    for (const code of ["P1", "A1", "N1", "OTHER"]) {
      for (const phase of ["query", "connect"] as const) {
        const error = classify(driverError({ code }), phase);
        expect(`${error.message} ${JSON.stringify(error)}`).not.toMatch(/oksung|192\.168|denied to user|s3cr3t/);
      }
    }
  });
});
