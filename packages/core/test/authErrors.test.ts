import { describe, expect, it } from "vitest";
import { ConflictError, ForbiddenError, GptdbaError, PermissionDeniedError, UnauthenticatedError } from "../src/errors";

describe("auth errors (GPTWEB-6)", () => {
  it("ForbiddenError is FORBIDDEN and distinct from the DB-level PERMISSION_DENIED", () => {
    const error = new ForbiddenError("edit");
    expect(error).toBeInstanceOf(GptdbaError);
    expect(error).not.toBeInstanceOf(PermissionDeniedError);
    expect(error.code).toBe("FORBIDDEN");
    expect(error.required).toBe("edit");
    expect(JSON.parse(JSON.stringify(error))).toMatchObject({ code: "FORBIDDEN" });
  });

  it("UnauthenticatedError is UNAUTHENTICATED with a fixed message", () => {
    const error = new UnauthenticatedError();
    expect(error.code).toBe("UNAUTHENTICATED");
    expect(error.message).toBe("Authentication required");
  });

  it("ConflictError is CONFLICT", () => {
    expect(new ConflictError("Connection name already in use").code).toBe("CONFLICT");
  });
});
