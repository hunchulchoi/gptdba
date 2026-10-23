import { AUDIT_DEFAULT_RETENTION_DAYS, AUDIT_MIN_RETENTION_DAYS, AuditStore } from "@gptdba/core";
import type { CollectorRunner } from "./collector";

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 10_000;
const NAME = "GPTDBA_AUDIT_RETENTION_DAYS";

/** Retention in days from the environment. A bad value stops the start: silently keeping or dropping audit data is worse. */
export function loadAuditRetentionDays(env: NodeJS.ProcessEnv): number {
  const raw = env[NAME]?.trim();
  if (raw === undefined || raw === "") {
    return AUDIT_DEFAULT_RETENTION_DAYS;
  }
  const value = /^[0-9]{1,6}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isInteger(value) || value < AUDIT_MIN_RETENTION_DAYS) {
    throw new Error(`${NAME} must be a whole number of days, at least ${AUDIT_MIN_RETENTION_DAYS}`);
  }
  return value;
}

export interface AuditPurgeOptions {
  store: AuditStore;
  retentionDays: number;
  now?: () => number;
  log?: { error(fields: object, message: string): void; info(fields: object, message: string): void };
}

/**
 * Deletes audit events older than the retention, 10 000 rows per statement, once a day. A CollectorRunner so it runs
 * only on the instance holding the collector lease (next to the other periodic jobs).
 */
export class AuditPurgeJob implements CollectorRunner {
  private timer: NodeJS.Timeout | undefined;
  private active = false;

  constructor(private readonly o: AuditPurgeOptions) {}

  async runOnce(): Promise<number> {
    const cutoff = new Date((this.o.now ?? Date.now)() - this.o.retentionDays * DAY_MS).toISOString();
    let total = 0;
    for (;;) {
      const removed = await this.o.store.purgeBefore(cutoff, BATCH);
      total += removed;
      if (removed === 0) {
        return total;
      }
    }
  }

  async activate(): Promise<undefined> {
    this.active = true;
    await this.tick();
    return undefined;
  }

  async deactivate(): Promise<void> {
    this.active = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  shutdown(): Promise<void> {
    return this.deactivate();
  }

  private async tick(): Promise<void> {
    try {
      const removed = await this.runOnce();
      if (removed > 0) {
        this.o.log?.info({ removed, retentionDays: this.o.retentionDays }, "audit events purged");
      }
    } catch (error) {
      this.o.log?.error({ errorName: (error as Error)?.name, code: (error as { code?: unknown })?.code }, "audit purge failed");
    }
    if (this.active) {
      this.timer = setTimeout(() => void this.tick(), DAY_MS);
      this.timer.unref();
    }
  }
}
