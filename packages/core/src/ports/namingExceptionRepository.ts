import type { NamingRule } from "../api/contracts";
import { InvalidArgumentError } from "../errors";

export const NAMING_RULES: readonly NamingRule[] = ["UNKNOWN_WORD", "NON_STANDARD_WORD", "DOMAIN_MISMATCH", "UNREGISTERED_TERM"];
export const MAX_EXCEPTION_REASON = 500;
export const MAX_EXCEPTION_ITEMS = 200;
export const MAX_EXCEPTION_COLUMN_ID = 2048;

export const isNamingRule = (value: unknown): value is NamingRule => typeof value === "string" && (NAMING_RULES as readonly string[]).includes(value);

/** An approved exception to one naming rule for one column of one connection (GPTWEB-28 §4). Keyed by (connection, column, rule); the column id survives recollection. */
export interface NamingException {
  connectionId: string;
  columnId: string;
  rule: NamingRule;
  reason: string;
  /** Null when the approver was deleted. */
  approvedBy: string | null;
  approvedAt: string;
}

export interface NamingExceptionItem {
  columnId: string;
  rule: NamingRule;
  reason: string;
}

/** Trims the reason (1..500 characters) and checks the rule and column id. */
export function normalizeExceptionItem(item: NamingExceptionItem): NamingExceptionItem {
  const reason = typeof item?.reason === "string" ? item.reason.trim() : "";
  if (reason === "" || Array.from(reason).length > MAX_EXCEPTION_REASON) {
    throw new InvalidArgumentError(`reason must be 1 to ${MAX_EXCEPTION_REASON} characters`);
  }
  if (!isNamingRule(item.rule)) {
    throw new InvalidArgumentError("Unknown naming rule");
  }
  if (typeof item.columnId !== "string" || item.columnId === "" || item.columnId.length > MAX_EXCEPTION_COLUMN_ID) {
    throw new InvalidArgumentError("columnId is required");
  }
  return { columnId: item.columnId, rule: item.rule, reason };
}

/**
 * Stored exceptions. Rights (connection admin) and the check that the column exists are the service's business.
 * Deleting a connection deletes its exceptions; deleting the approver keeps them with `approvedBy` null.
 */
export interface NamingExceptionRepository {
  /** All exceptions of the connection ordered by column id, then rule. */
  list(connectionId: string): Promise<NamingException[]>;
  /** Adds or replaces exceptions (a repeated (column, rule) takes the new reason, approver and time). All or nothing. */
  approve(connectionId: string, items: NamingExceptionItem[], approvedBy: string | null): Promise<NamingException[]>;
  /** True when an exception existed. */
  revoke(connectionId: string, columnId: string, rule: NamingRule): Promise<boolean>;
}
