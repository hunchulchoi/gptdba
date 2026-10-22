import { describe, expect, it } from "vitest";
import { isApiError } from "../src/api/contracts";

describe("isApiError", () => {
  it("accepts objects with string code and message", () => {
    expect(isApiError({ code: "NOT_FOUND", message: "no route" })).toBe(true);
  });

  it("rejects other shapes", () => {
    expect(isApiError(null)).toBe(false);
    expect(isApiError({ code: 404, message: "x" })).toBe(false);
    expect(isApiError({ code: "X" })).toBe(false);
    expect(isApiError("error")).toBe(false);
  });
});
