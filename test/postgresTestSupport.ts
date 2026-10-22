import { randomBytes } from "node:crypto";

/** Postgres tests run only when this env var points at a disposable-friendly database. */
export const TEST_DATABASE_URL = process.env.GPTDBA_TEST_DATABASE_URL;

/** Unique throwaway schema; tests must never touch `gptdba` or `public`. */
export function randomTestSchema(): string {
  return `gptdba_test_${randomBytes(6).toString("hex")}`;
}
