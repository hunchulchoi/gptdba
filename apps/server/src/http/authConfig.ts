export interface AuthConfig {
  cookieSecure: boolean;
  allowedOrigins: string[];
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
  trustProxy: boolean;
  /** GPTWEB-38: password logins of users without a passkey become enrollment-only sessions. */
  requirePasskey: boolean;
  /** WebAuthn relying party id (a host name) and display name. */
  rpId: string;
  rpName: string;
}

const DEV_ORIGINS = ["http://localhost:5173", "http://127.0.0.1:5173"];

function positive(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined || value.trim() === "") {
    return fallback;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
  return parsed;
}

/** Reads the web-auth settings from the environment. Throws a clear error for unsafe production setups. */
export function loadAuthConfig(env: Record<string, string | undefined>): AuthConfig {
  const production = env.NODE_ENV === "production";
  const cookieSecure = env.GPTDBA_COOKIE_SECURE === undefined ? true : env.GPTDBA_COOKIE_SECURE.trim().toLowerCase() !== "false";
  if (production && !cookieSecure) {
    throw new Error("GPTDBA_COOKIE_SECURE=false is not allowed in production");
  }
  const rawOrigins = env.GPTDBA_ALLOWED_ORIGINS?.trim();
  if (production && !rawOrigins) {
    throw new Error("GPTDBA_ALLOWED_ORIGINS is required in production (comma-separated origins such as https://gptdba.example.com)");
  }
  const allowedOrigins = rawOrigins
    ? rawOrigins.split(",").map((entry) => {
        const text = entry.trim().replace(/\/+$/, "");
        try {
          const url = new URL(text);
          if (url.origin !== text) {
            throw new Error("not an origin");
          }
          return text;
        } catch {
          throw new Error("GPTDBA_ALLOWED_ORIGINS must list origins like https://host[:port], without paths");
        }
      })
    : DEV_ORIGINS;
  const requireRaw = env.GPTDBA_REQUIRE_PASSKEY?.trim().toLowerCase();
  if (requireRaw !== undefined && requireRaw !== "" && requireRaw !== "true" && requireRaw !== "false") {
    throw new Error("GPTDBA_REQUIRE_PASSKEY must be true or false");
  }
  const rpId = (env.GPTDBA_WEBAUTHN_RP_ID?.trim() || new URL(allowedOrigins[0]).hostname).toLowerCase();
  // The browser only accepts an RP ID that is the page's host or a parent domain of it; a mismatch would make every
  // passkey ceremony fail, so refuse to start instead.
  // An RP ID derived from the first origin is trusted as is (several unrelated hosts may be allowed, only some use passkeys).
  for (const origin of env.GPTDBA_WEBAUTHN_RP_ID?.trim() ? allowedOrigins : []) {
    const host = new URL(origin).hostname.toLowerCase();
    if (host !== rpId && !host.endsWith(`.${rpId}`)) {
      throw new Error("GPTDBA_WEBAUTHN_RP_ID must be the host name of every allowed origin or a parent domain of it");
    }
  }
  return {
    cookieSecure,
    allowedOrigins,
    idleTimeoutMs: positive(env.GPTDBA_SESSION_IDLE_MINUTES, "GPTDBA_SESSION_IDLE_MINUTES", 8 * 60) * 60_000,
    absoluteTimeoutMs: positive(env.GPTDBA_SESSION_ABSOLUTE_HOURS, "GPTDBA_SESSION_ABSOLUTE_HOURS", 7 * 24) * 3_600_000,
    trustProxy: env.GPTDBA_TRUST_PROXY?.trim().toLowerCase() === "true",
    requirePasskey: requireRaw === "true",
    rpId,
    rpName: env.GPTDBA_WEBAUTHN_RP_NAME?.trim() || "GPTDBA",
  };
}
