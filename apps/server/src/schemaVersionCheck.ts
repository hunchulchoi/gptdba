import type { HealthSchemaStatus } from "@gptdba/core";

/** Port: compares the migrated application schema with what this build expects. */
export interface SchemaVersionCheck {
  /** The migration version this build needs (known without touching the database). */
  readonly expected: number;
  /** `ok` = the database is at or ahead of `expected` (an older server keeps working on an expanded schema). */
  check(): Promise<HealthSchemaStatus>;
}
