import { describe, expect, it } from "vitest";
import { fetchHealth } from "../src/api/client";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("fetchHealth", () => {
  it("returns ok for a 200 health body", async () => {
    const health = { status: "ok", db: { connected: true, extensions: { vector: "0.8.7" } } };
    const calls: string[] = [];
    const result = await fetchHealth(async (input) => {
      calls.push(String(input));
      return jsonResponse(200, health);
    });
    expect(calls).toEqual(["/api/v1/health"]);
    expect(result).toEqual({ kind: "ok", health });
  });

  it("returns degraded for a 503 health body", async () => {
    const health = { status: "degraded", db: { connected: false, error: "ECONNREFUSED" } };
    const result = await fetchHealth(async () => jsonResponse(503, health));
    expect(result).toEqual({ kind: "degraded", health });
  });

  it("returns error with the API message for an ApiError body", async () => {
    const result = await fetchHealth(async () => jsonResponse(500, { code: "INTERNAL_ERROR", message: "Internal server error" }));
    expect(result).toEqual({ kind: "error", message: "Internal server error" });
  });

  it("returns error for an unparseable non-ok response", async () => {
    const result = await fetchHealth(async () => new Response("<html>bad gateway</html>", { status: 502 }));
    expect(result).toEqual({ kind: "error", message: "HTTP 502" });
  });

  it("returns error on network failure", async () => {
    const result = await fetchHealth(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(result).toEqual({ kind: "error", message: "Network error" });
  });
});
