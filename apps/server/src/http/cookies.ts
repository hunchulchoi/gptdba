export function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) {
      continue;
    }
    const name = part.slice(0, index).trim();
    if (!name || name in result) {
      continue; // first one wins
    }
    try {
      result[name] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      // undecodable value: ignore the cookie
    }
  }
  return result;
}

export interface CookieOptions {
  path?: string;
  maxAgeSeconds?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Lax" | "Strict" | "None";
}

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const SAFE_VALUE = /^[A-Za-z0-9._~%+/=-]*$/;

export function serializeCookie(name: string, value: string, options: CookieOptions): string {
  if (!TOKEN.test(name) || !SAFE_VALUE.test(value)) {
    throw new Error("Invalid cookie name or value");
  }
  let text = `${name}=${value}`;
  if (options.path) text += `; Path=${options.path}`;
  if (options.maxAgeSeconds !== undefined) text += `; Max-Age=${Math.max(0, Math.floor(options.maxAgeSeconds))}`;
  if (options.httpOnly) text += "; HttpOnly";
  if (options.secure) text += "; Secure";
  if (options.sameSite) text += `; SameSite=${options.sameSite}`;
  return text;
}
