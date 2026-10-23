import { describe, expect, it } from "vitest";
import { loadAuthConfig } from "../src/http/authConfig";

describe("loadAuthConfig", () => {
  it("defaults to Secure cookies and dev origins outside production", () => {
    const config = loadAuthConfig({});
    expect(config.cookieSecure).toBe(true);
    expect(config.allowedOrigins).toEqual(["http://localhost:5173", "http://127.0.0.1:5173"]);
  });

  it("reads overrides", () => {
    const config = loadAuthConfig({ GPTDBA_COOKIE_SECURE: "false", GPTDBA_ALLOWED_ORIGINS: "https://a.example, https://b.example/", GPTDBA_SESSION_IDLE_MINUTES: "30", GPTDBA_SESSION_ABSOLUTE_HOURS: "12" });
    expect(config.cookieSecure).toBe(false);
    expect(config.allowedOrigins).toEqual(["https://a.example", "https://b.example"]);
    expect(config.idleTimeoutMs).toBe(30 * 60_000);
    expect(config.absoluteTimeoutMs).toBe(12 * 3_600_000);
  });

  it("requires explicit origins and Secure cookies in production", () => {
    expect(() => loadAuthConfig({ NODE_ENV: "production" })).toThrow(/GPTDBA_ALLOWED_ORIGINS/);
    expect(() => loadAuthConfig({ NODE_ENV: "production", GPTDBA_ALLOWED_ORIGINS: "https://a.example", GPTDBA_COOKIE_SECURE: "false" })).toThrow(/GPTDBA_COOKIE_SECURE/);
    expect(loadAuthConfig({ NODE_ENV: "production", GPTDBA_ALLOWED_ORIGINS: "https://a.example" }).cookieSecure).toBe(true);
  });

  it("rejects malformed origins", () => {
    expect(() => loadAuthConfig({ GPTDBA_ALLOWED_ORIGINS: "not a url" })).toThrow(/GPTDBA_ALLOWED_ORIGINS/);
  });

  describe("passkeys (GPTWEB-38)", () => {
    it("defaults: not required, RP ID = host of the first origin (no port), RP name GPTDBA", () => {
      expect(loadAuthConfig({})).toMatchObject({ requirePasskey: false, rpId: "localhost", rpName: "GPTDBA" });
      expect(loadAuthConfig({ GPTDBA_ALLOWED_ORIGINS: "https://gptdba.devfor.link, https://other.example" })).toMatchObject({ rpId: "gptdba.devfor.link" });
      expect(loadAuthConfig({ GPTDBA_ALLOWED_ORIGINS: "http://localhost:8787" }).rpId).toBe("localhost");
    });

    it("reads overrides", () => {
      const config = loadAuthConfig({ GPTDBA_REQUIRE_PASSKEY: "true", GPTDBA_ALLOWED_ORIGINS: "https://a.devfor.link", GPTDBA_WEBAUTHN_RP_ID: "devfor.link", GPTDBA_WEBAUTHN_RP_NAME: "Team DB" });
      expect(config).toMatchObject({ requirePasskey: true, rpId: "devfor.link", rpName: "Team DB" });
      expect(loadAuthConfig({ GPTDBA_REQUIRE_PASSKEY: "false" }).requirePasskey).toBe(false);
    });

    it("refuses a malformed switch, and an RP ID that is not the host or a parent domain of every allowed origin", () => {
      expect(() => loadAuthConfig({ GPTDBA_REQUIRE_PASSKEY: "yes" })).toThrow(/GPTDBA_REQUIRE_PASSKEY/);
      expect(() => loadAuthConfig({ GPTDBA_ALLOWED_ORIGINS: "https://a.example", GPTDBA_WEBAUTHN_RP_ID: "b.example" })).toThrow(/GPTDBA_WEBAUTHN_RP_ID/);
      expect(() => loadAuthConfig({ GPTDBA_ALLOWED_ORIGINS: "https://evilexample.com", GPTDBA_WEBAUTHN_RP_ID: "example.com" })).toThrow(/GPTDBA_WEBAUTHN_RP_ID/);
      expect(() => loadAuthConfig({ GPTDBA_ALLOWED_ORIGINS: "https://a.example", GPTDBA_WEBAUTHN_RP_ID: "https://a.example" })).toThrow(/GPTDBA_WEBAUTHN_RP_ID/);
    });
  });
});
