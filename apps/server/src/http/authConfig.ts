export interface AuthConfig {
  cookieSecure: boolean;
  allowedOrigins: string[];
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
  trustProxy: boolean;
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
  return {
    cookieSecure,
    allowedOrigins,
    idleTimeoutMs: positive(env.GPTDBA_SESSION_IDLE_MINUTES, "GPTDBA_SESSION_IDLE_MINUTES", 8 * 60) * 60_000,
    absoluteTimeoutMs: positive(env.GPTDBA_SESSION_ABSOLUTE_HOURS, "GPTDBA_SESSION_ABSOLUTE_HOURS", 7 * 24) * 3_600_000,
    trustProxy: env.GPTDBA_TRUST_PROXY?.trim().toLowerCase() === "true",
  };
}
