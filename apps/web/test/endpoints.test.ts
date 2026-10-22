import { describe, expect, it } from "vitest";
import { ApiRequestError, createHttp } from "../src/api/http";
import { createApi, paths } from "../src/api/endpoints";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("paths", () => {
  it("encodes every segment (object ids, names with / % #)", () => {
    expect(paths.object("c1", "table:public.t0")).toBe("/api/v1/connections/c1/objects/table%3Apublic.t0");
    expect(paths.object("c/1", "a/b%c#d")).toBe("/api/v1/connections/c%2F1/objects/a%2Fb%25c%23d");
    expect(paths.columns("c1", "a/b%c#d")).toBe("/api/v1/connections/c1/objects/a%2Fb%25c%23d/columns");
  });

  it("encodes query values and propagates collection", () => {
    expect(paths.objects("c1", { schema: "s/1 %", limit: 500, cursor: "x&y" })).toBe(
      "/api/v1/connections/c1/objects?schema=s%2F1%20%25&cursor=x%26y&limit=500",
    );
    expect(paths.schemas("c1", "col-1")).toBe("/api/v1/connections/c1/schemas?collection=col-1");
    expect(paths.schemas("c1")).toBe("/api/v1/connections/c1/schemas");
    expect(paths.object("c1", "o", "col-1")).toBe("/api/v1/connections/c1/objects/o?collection=col-1");
    expect(paths.columns("c1", "o", "col-1")).toBe("/api/v1/connections/c1/objects/o/columns?collection=col-1");
    expect(paths.objects("c1", { schema: "s", collection: "col-1" })).toContain("collection=col-1");
  });

  it("builds the collections paths", () => {
    expect(paths.collections("c1", { limit: 1 })).toBe("/api/v1/connections/c1/collections?limit=1");
    expect(paths.collections("c1")).toBe("/api/v1/connections/c1/collections");
  });
});

describe("http", () => {
  it("returns parsed JSON and sends same-origin credentials", async () => {
    let init: RequestInit | undefined;
    const http = createHttp(async (_input, i) => {
      init = i;
      return json(200, { ok: 1 });
    });
    expect(await http.get("/x")).toEqual({ ok: 1 });
    expect(init?.credentials).toBe("same-origin");
  });

  it("posts JSON bodies and tolerates 204", async () => {
    let init: RequestInit | undefined;
    const http = createHttp(async (_input, i) => {
      init = i;
      return new Response(null, { status: 204 });
    });
    expect(await http.post("/x", { a: 1 })).toBeUndefined();
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe('{"a":1}');
  });

  it("maps an ApiError body", async () => {
    const http = createHttp(async () => json(404, { code: "NOT_FOUND", message: "nope" }));
    await expect(http.get("/x")).rejects.toMatchObject({ status: 404, code: "NOT_FOUND", message: "nope" });
    await expect(http.get("/x")).rejects.toBeInstanceOf(ApiRequestError);
  });

  it("falls back to HTTP_<status> for a non-JSON body", async () => {
    const http = createHttp(async () => new Response("<html>bad</html>", { status: 502 }));
    await expect(http.get("/x")).rejects.toMatchObject({ status: 502, code: "HTTP_502" });
  });

  it("maps fetch failures to NETWORK", async () => {
    const http = createHttp(async () => {
      throw new TypeError("Failed to fetch");
    });
    await expect(http.get("/x")).rejects.toMatchObject({ status: 0, code: "NETWORK" });
  });
});

describe("createApi", () => {
  it("startCollection posts to /collections", async () => {
    const calls: [string, string | undefined][] = [];
    const api = createApi(
      createHttp(async (input, init) => {
        calls.push([input, init?.method]);
        return json(202, { collectionId: "x", status: "pending" });
      }),
    );
    await api.startCollection("c1");
    expect(calls).toEqual([["/api/v1/connections/c1/collections", "POST"]]);
  });
});
