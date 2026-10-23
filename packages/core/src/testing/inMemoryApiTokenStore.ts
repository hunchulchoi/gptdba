import { TokenLimitError } from "../errors";
import type { ApiTokenRecord, ApiTokenStore } from "../ports/apiTokens";

const RETAIN_MS = 30 * 24 * 60 * 60 * 1000;

export class InMemoryApiTokenStore implements ApiTokenStore {
  private readonly rows = new Map<string, ApiTokenRecord>();
  /** How many times `touch` actually wrote (lets tests assert write throttling). */
  touchCount = 0;

  async insert(record: ApiTokenRecord, limit: { maxActive: number; now: string }): Promise<void> {
    const now = Date.parse(limit.now);
    let active = 0;
    for (const [id, row] of this.rows) {
      if (row.userId !== record.userId) continue;
      const endedAt = row.revokedAt ? Date.parse(row.revokedAt) : Date.parse(row.expiresAt);
      if (endedAt <= now) {
        if (endedAt < now - RETAIN_MS) this.rows.delete(id);
      } else {
        active += 1;
      }
    }
    if (active >= limit.maxActive) {
      throw new TokenLimitError(limit.maxActive);
    }
    if ([...this.rows.values()].some((row) => row.tokenHash === record.tokenHash)) {
      throw new Error("duplicate token hash");
    }
    this.rows.set(record.id, { ...record, scopes: [...record.scopes] });
  }

  async findByHash(tokenHash: string): Promise<ApiTokenRecord | null> {
    const row = [...this.rows.values()].find((candidate) => candidate.tokenHash === tokenHash);
    return row ? { ...row, scopes: [...row.scopes] } : null;
  }

  async listForUser(userId: string, limit: number): Promise<ApiTokenRecord[]> {
    return [...this.rows.values()]
      .filter((row) => row.userId === userId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((row) => ({ ...row, scopes: [...row.scopes] }));
  }

  async revoke(userId: string, id: string, at: string): Promise<boolean> {
    const row = this.rows.get(id);
    if (!row || row.userId !== userId) return false;
    row.revokedAt ??= at;
    return true;
  }

  async touch(id: string, at: string, minIntervalMs: number): Promise<void> {
    const row = this.rows.get(id);
    if (row && (!row.lastUsedAt || Date.parse(at) - Date.parse(row.lastUsedAt) >= minIntervalMs)) {
      row.lastUsedAt = at;
      this.touchCount += 1;
    }
  }
}
