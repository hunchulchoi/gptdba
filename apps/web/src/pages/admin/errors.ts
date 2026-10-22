import { ApiRequestError } from "../../api/http";
import { adminMessages as t } from "../../i18n/messages";

/** Web-local copy of core's MIN_PASSWORD_LENGTH / MAX_PASSWORD_LENGTH (packages/core/src/domain/userRules.ts): core is imported for types only. */
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 1024;

/** Client-side check of a new password; undefined = fine. */
export function passwordProblem(password: string): string | undefined {
  if (password.length < MIN_PASSWORD_LENGTH) return t.passwordTooShort(MIN_PASSWORD_LENGTH);
  if (password.length > MAX_PASSWORD_LENGTH) return t.passwordTooLong(MAX_PASSWORD_LENGTH);
  return undefined;
}

/**
 * Korean text for a rejected write. Server messages are English developer text, so known ones are matched
 * defensively (code + substring) and everything else gets a generic line with the code.
 * 401/403 are handled by callers; returns undefined for failures that are not a rejected request (network, 5xx).
 */
export function reasonOf(error: unknown): string | undefined {
  if (!(error instanceof ApiRequestError)) return undefined;
  if (error.status === 429) return t.rateLimited;
  if (error.status === 409) return t.conflictExists;
  if (error.status !== 400 && error.status !== 422) return undefined;
  const m = error.message;
  const lower = m.toLowerCase();
  const least = /at least (\d+) characters/i.exec(m);
  if (lower.includes("password") && least) return t.passwordTooShort(Number(least[1]));
  const most = /at most (\d+) characters/i.exec(m);
  if (lower.includes("password") && most) return t.passwordTooLong(Number(most[1]));
  if (lower.includes("last active system administrator")) return t.lastAdmin;
  if (lower.includes("your own account")) return t.selfProtect;
  if (lower.includes("own password")) return t.selfPassword;
  if (lower.includes("displayname")) return t.displayNameBlank;
  if (lower.includes("login must be")) return t.loginRule;
  if (lower.includes("unsafe table exclusion")) return t.exclusionUnsafe;
  if (lower.includes("invalid table exclusion")) return t.exclusionInvalid;
  if (lower.includes("too many entries")) return t.tooManyEntries;
  return t.requestFailed(error.code);
}
