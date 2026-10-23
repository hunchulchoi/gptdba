import { describe, expect, it } from "vitest";
import { ForbiddenError, NotFoundError, QueryFailedError } from "@gptdba/core";
import { HttpApiError } from "../src/http/httpError";
import { bearerFrom, bearerMayCall } from "../src/http/tokenScope";
import { capResult, fitPage, errorResult, toolError } from "../src/mcp/result";

const log = { error: () => undefined, warn: () => undefined };

describe("capResult", () => {
  it("leaves small results alone", () => {
    const data = { a: [1, 2, 3] };
    expect(capResult(data, 1000)).toBe(data);
  });

  it("halves the biggest list until it fits and flags truncation, keeping a prefix", () => {
    const items = Array.from({ length: 1000 }, (_, i) => ({ i, text: "x".repeat(50) }));
    const out = capResult({ name: "keep", items, small: [1, 2] }, 10_000) as { name: string; items: { i: number }[]; small: number[]; truncated: boolean };
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(10_000);
    expect(out.truncated).toBe(true);
    expect(out.name).toBe("keep");
    expect(out.small).toEqual([1, 2]);
    expect(out.items.length).toBeGreaterThan(10);
    expect(out.items.map((x) => x.i)).toEqual(out.items.map((_, i) => i));
  });

  it("cuts a long text (DDL) and never exceeds the limit", () => {
    const out = capResult({ ddl: "z".repeat(50_000) }, 5000) as { ddl: string; truncated: boolean };
    expect(out.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(out))).toBeLessThanOrEqual(5000);
    expect(out.ddl.length).toBeGreaterThan(1000);
  });

  it("refuses to cut a result that carries a cursor (the tool must re-page instead)", () => {
    const data = { objects: Array.from({ length: 500 }, () => "y".repeat(40)), nextCursor: "abc" };
    expect(() => capResult(data, 2000)).toThrow(/cursor/i);
    expect(capResult({ objects: ["a"], nextCursor: "abc" }, 2000)).toMatchObject({ nextCursor: "abc" });
  });

  it("fitPage shrinks the page size until the result fits, keeping the cursor exact", async () => {
    const all = Array.from({ length: 100 }, (_, i) => ({ i, text: "x".repeat(100) }));
    const fetchPage = async (limit: number, from: number) => ({ items: all.slice(from, from + limit), ...(from + limit < all.length ? { nextCursor: String(from + limit) } : {}) });
    const seen: number[] = [];
    let from = 0;
    for (;;) {
      const page = await fitPage(10, (limit) => fetchPage(limit, from), 3000);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(3000);
      seen.push(...page.items.map((x) => x.i));
      if (!page.nextCursor) break;
      expect(Number(page.nextCursor)).toBe(from + page.items.length);
      from = Number(page.nextCursor);
    }
    expect(seen).toEqual(all.map((x) => x.i));
  });

  it("does not mutate its input", () => {
    const data = { items: Array.from({ length: 500 }, () => "y".repeat(40)) };
    capResult(data, 2000);
    expect(data.items).toHaveLength(500);
  });
});

describe("toolError", () => {
  it("passes fixed domain messages and hides everything else", () => {
    expect(toolError(new NotFoundError("Connection", "c1"), log).content[0].text).toContain("not found");
    expect(toolError(new ForbiddenError("x"), log).isError).toBe(true);
    expect(toolError(new HttpApiError(502, "SOURCE_UNREACHABLE", "Could not reach the source database"), log).content[0].text).toBe("SOURCE_UNREACHABLE: Could not reach the source database");
    const unexpected = toolError(new Error("password=hunter2 at db.internal"), log);
    expect(unexpected.content[0].text).toBe("INTERNAL_ERROR: Internal server error");
    expect(toolError(new QueryFailedError("app-store", new Error("relation secrets does not exist")), log).content[0].text).not.toContain("secrets");
    expect(errorResult("X", "y").isError).toBe(true);
  });
});

describe("bearerMayCall / bearerFrom", () => {
  it("allows only GET/HEAD on read connection routes and the two connection-less reads", () => {
    expect(bearerMayCall("GET", "/api/v1/connections", undefined)).toBe(true);
    expect(bearerMayCall("GET", "/api/v1/auth/me", undefined)).toBe(true);
    expect(bearerMayCall("HEAD", "/api/v1/connections/:cid/objects", "read")).toBe(true);
    expect(bearerMayCall("GET", "/api/v1/connections/:cid/objects/:oid/preview", "preview")).toBe(false);
    for (const need of ["collect", "edit", "admin", undefined] as const) {
      expect(bearerMayCall("GET", "/api/v1/connections/:cid/x", need)).toBe(false);
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      expect(bearerMayCall(method, "/api/v1/connections", undefined)).toBe(false);
      expect(bearerMayCall(method, "/api/v1/connections/:cid/objects", "read")).toBe(false);
    }
    expect(bearerMayCall("GET", "/api/v1/me/tokens", undefined)).toBe(false);
    expect(bearerMayCall("GET", "/api/v1/users", undefined)).toBe(false);
    expect(bearerMayCall("GET", "/api/v1/connections-evil", "read")).toBe(false);
    expect(bearerMayCall("GET", undefined, "read")).toBe(false);
  });

  it("parses the Bearer scheme only", () => {
    expect(bearerFrom(undefined)).toBeUndefined();
    expect(bearerFrom("Basic abc")).toBeUndefined();
    expect(bearerFrom("abc")).toBeUndefined();
    expect(bearerFrom("Bearer abc")).toBe("abc");
    expect(bearerFrom("bearer   abc ")).toBe("abc");
    expect(bearerFrom("Bearer")).toBe("");
    expect(bearerFrom(["Bearer a", "Bearer b"])).toBe("a");
  });
});
