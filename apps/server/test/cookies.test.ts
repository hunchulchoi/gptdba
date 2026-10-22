import { describe, expect, it } from "vitest";
import { parseCookies, serializeCookie } from "../src/http/cookies";

describe("cookies", () => {
  it("parses a Cookie header", () => {
    expect(parseCookies("a=1; b=two%20words;  c=3")).toEqual({ a: "1", b: "two words", c: "3" });
    expect(parseCookies(undefined)).toEqual({});
    expect(parseCookies("garbage; =x; ok=1")).toEqual({ ok: "1" });
  });

  it("serializes with the security attributes", () => {
    const text = serializeCookie("s", "v", { httpOnly: true, secure: true, sameSite: "Lax", path: "/", maxAgeSeconds: 60 });
    expect(text).toBe("s=v; Path=/; Max-Age=60; HttpOnly; Secure; SameSite=Lax");
    expect(serializeCookie("s", "", { maxAgeSeconds: 0, path: "/" })).toBe("s=; Path=/; Max-Age=0");
  });

  it("rejects values that could inject attributes", () => {
    expect(() => serializeCookie("s", "a;b", {})).toThrow();
    expect(() => serializeCookie("bad name", "v", {})).toThrow();
  });
});
