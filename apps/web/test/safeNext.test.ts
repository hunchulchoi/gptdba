import { describe, expect, it } from "vitest";
import { safeNext } from "../src/lib/safeNext";

describe("safeNext", () => {
  it("accepts app-relative paths", () => {
    expect(safeNext("/c/x/o/y?collection=z")).toBe("/c/x/o/y?collection=z");
    expect(safeNext("/")).toBe("/");
  });
  it.each(["//evil.com", "/\\evil", "https://evil.com", "javascript:alert(1)", "", null, undefined, "c/x", "/\tx", "/a\\b"])("rejects %j", (value) => {
    expect(safeNext(value as string | null | undefined)).toBe("/");
  });
  it("does not bounce back to /login", () => {
    expect(safeNext("/login?next=/x")).toBe("/");
  });
});
