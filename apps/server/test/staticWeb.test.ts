import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/server";
import { resolveWebDist } from "../src/http/staticWeb";

const healthCheck = { async check() { return { connected: true, extensions: {} }; } };

describe("production static web serving", () => {
  let dist: string;
  let app: ReturnType<typeof buildServer>;

  beforeAll(async () => {
    dist = mkdtempSync(path.join(os.tmpdir(), "gptdba-dist-"));
    mkdirSync(path.join(dist, "assets"));
    mkdirSync(path.join(dist, "web"));
    writeFileSync(path.join(dist, "secret.txt"), "outside");
    const webRoot = path.join(dist, "web");
    mkdirSync(path.join(webRoot, "assets"));
    writeFileSync(path.join(webRoot, "index.html"), "<!doctype html><title>GPTDBA</title><div id=root></div>");
    writeFileSync(path.join(webRoot, "assets", "index-AbC123de.js"), "console.log(1)");
    writeFileSync(path.join(webRoot, "assets", "style-AbC123de.css"), "body{}");
    writeFileSync(path.join(webRoot, "favicon.svg"), "<svg/>");
    app = buildServer({ healthCheck, webDist: webRoot, version: "v1.2.3" });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
    rmSync(dist, { recursive: true, force: true });
  });

  const get = (url: string, accept = "text/html") => app.inject({ method: "GET", url, headers: { accept } });

  it("serves index.html at / without caching, with security headers", async () => {
    const res = await get("/");
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.headers["cache-control"]).toBe("no-cache");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    const csp = String(res.headers["content-security-policy"]);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline'");
    expect(csp).toContain("script-src 'self'");
    expect(res.body).toContain("GPTDBA");
  });

  it("serves hashed assets as immutable with the right type", async () => {
    const js = await get("/assets/index-AbC123de.js", "*/*");
    expect(js.statusCode).toBe(200);
    expect(js.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(js.headers["content-type"]).toContain("javascript");
    const css = await get("/assets/style-AbC123de.css", "*/*");
    expect(css.headers["content-type"]).toContain("text/css");
  });

  it("serves other files revalidated, not immutable", async () => {
    const res = await get("/favicon.svg", "*/*");
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-cache");
    expect(res.headers["content-type"]).toContain("image/svg+xml");
  });

  it("falls back to index.html for client routes that accept HTML", async () => {
    const res = await get("/connections/abc/objects/xyz");
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("id=root");
    expect(res.headers["cache-control"]).toBe("no-cache");
  });

  it("answers 404 for missing asset files instead of index.html", async () => {
    expect((await get("/assets/missing-AbC123de.js", "*/*")).statusCode).toBe(404);
  });

  it("never shadows /api: unknown API routes stay JSON 404", async () => {
    const res = await get("/api/v1/nope");
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).code).toBe("NOT_FOUND");
    const bare = await get("/api");
    expect(bare.statusCode).toBe(404);
    expect(bare.headers["content-type"]).toContain("application/json");
  });

  it("applies the /api exclusion to the decoded path (encoded variants stay JSON 404)", async () => {
    for (const url of ["/%61pi/nope", "/api%2fnope", "/api%2Fnope", "/%61pi%2f", "/./api/nope", "/x/../api/nope", "//api/nope", "/%2e/api/x"]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(404);
      expect(res.headers["content-type"], url).toContain("application/json");
      expect(JSON.parse(res.body).code, url).toBe("NOT_FOUND");
    }
  });

  it("decodes once: %25-escapes are not decoded a second time", async () => {
    const res = await get("/%2561pi/nope"); // literal "/%61pi/nope" client route, not /api
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("id=root");
  });

  it("treats paths case-sensitively like the router: /API/x is a client route, not the API", async () => {
    const res = await get("/API/nope");
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("id=root");
  });

  it("rejects malformed encodings with a JSON 400", async () => {
    for (const url of ["/%E0%A4%A", "/%zz", "/assets/%"]) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(400);
      expect(JSON.parse(res.body).code).toBe("BAD_REQUEST");
    }
  });

  it("does not serve index.html to non-HTML or non-GET requests", async () => {
    expect((await get("/some/route", "application/json")).statusCode).toBe(404);
    const post = await app.inject({ method: "POST", url: "/some/route", headers: { accept: "text/html" } });
    expect(post.statusCode).toBe(404);
  });

  it("does not escape the dist directory", async () => {
    for (const url of ["/..%2Fsecret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt", "/%00"]) {
      const res = await get(url, "*/*");
      expect(res.body).not.toBe("outside");
    }
  });

  it("answers HEAD for the page", async () => {
    const res = await app.inject({ method: "HEAD", url: "/", headers: { accept: "text/html" } });
    expect(res.statusCode).toBe(200);
  });

  it("sets nosniff and Referrer-Policy on API responses too", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["referrer-policy"]).toBeDefined();
  });

  it("reports the app version on /health", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(JSON.parse(res.body).version).toBe("v1.2.3");
  });
});

describe("resolveWebDist", () => {
  it("prefers GPTDBA_WEB_DIST, falls back to an existing default, else undefined", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "gptdba-rw-"));
    try {
      expect(resolveWebDist({ GPTDBA_WEB_DIST: "/x/dist" }, dir)).toBe("/x/dist");
      expect(resolveWebDist({}, dir)).toBeUndefined();
      writeFileSync(path.join(dir, "index.html"), "x");
      expect(resolveWebDist({ GPTDBA_WEB_DIST: " " }, dir)).toBe(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("fails the start when the configured directory has no index.html", () => {
    expect(() => buildServer({ healthCheck, webDist: "/nonexistent-gptdba" })).toThrow();
  });
});

describe("without a web build", () => {
  it("keeps JSON 404 for everything and omits version when unset", async () => {
    const app = buildServer({ healthCheck });
    await app.ready();
    const res = await app.inject({ method: "GET", url: "/", headers: { accept: "text/html" } });
    expect(res.statusCode).toBe(404);
    expect(JSON.parse(res.body).code).toBe("NOT_FOUND");
    const health = await app.inject({ method: "GET", url: "/api/v1/health" });
    expect(JSON.parse(health.body).version).toBeUndefined();
    await app.close();
  });
});
