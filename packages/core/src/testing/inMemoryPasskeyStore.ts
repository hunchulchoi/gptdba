import { ConflictError, PasskeyLimitError } from "../errors";
import type { ChallengePurpose, NewChallenge, PasskeyDeleteResult, PasskeyRecord, PasskeyStore, WebAuthnChallengeStore } from "../ports/passkeys";

const copy = (row: PasskeyRecord): PasskeyRecord => ({ ...row, publicKey: Uint8Array.from(row.publicKey), transports: [...row.transports] });

export class InMemoryPasskeyStore implements PasskeyStore {
  private readonly rows = new Map<string, PasskeyRecord>();
  private readonly removedListeners: ((id: string) => void)[] = [];

  /** Mimics `sessions.passkey_credential_id ... on delete cascade`: called for every removed passkey id. */
  onRemoved(listener: (id: string) => void): void {
    this.removedListeners.push(listener);
  }

  has(id: string): boolean {
    return this.rows.has(id);
  }

  private remove(id: string): void {
    this.rows.delete(id);
    for (const listener of this.removedListeners) listener(id);
  }

  async insert(record: PasskeyRecord, limit: { max: number }): Promise<void> {
    if ([...this.rows.values()].some((row) => row.credentialId === record.credentialId)) {
      throw new ConflictError("Passkey already registered");
    }
    if ([...this.rows.values()].filter((row) => row.userId === record.userId).length >= limit.max) {
      throw new PasskeyLimitError(limit.max);
    }
    this.rows.set(record.id, copy(record));
  }

  async findByCredentialId(credentialId: string): Promise<PasskeyRecord | null> {
    const row = [...this.rows.values()].find((candidate) => candidate.credentialId === credentialId);
    return row ? copy(row) : null;
  }

  async listForUser(userId: string): Promise<PasskeyRecord[]> {
    return [...this.rows.values()]
      .filter((row) => row.userId === userId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map(copy);
  }

  async countForUser(userId: string): Promise<number> {
    return [...this.rows.values()].filter((row) => row.userId === userId).length;
  }

  async rename(userId: string, id: string, name: string): Promise<boolean> {
    const row = this.rows.get(id);
    if (!row || row.userId !== userId) return false;
    row.name = name;
    return true;
  }

  async delete(userId: string, id: string, options: { keepLast: boolean }): Promise<PasskeyDeleteResult> {
    const row = this.rows.get(id);
    if (!row || row.userId !== userId) return "not_found";
    if (options.keepLast && [...this.rows.values()].filter((candidate) => candidate.userId === userId).length <= 1) return "last"; // synchronous: atomic
    this.remove(id);
    return "deleted";
  }

  async deleteAllForUser(userId: string): Promise<number> {
    let count = 0;
    for (const [id, row] of this.rows) {
      if (row.userId === userId) {
        this.remove(id);
        count += 1;
      }
    }
    return count;
  }

  async recordUse(id: string, expectedCounter: number, newCounter: number, at: string): Promise<boolean> {
    const row = this.rows.get(id);
    if (!row || row.counter !== expectedCounter) return false;
    row.counter = newCounter;
    row.lastUsedAt = at;
    return true;
  }
}

interface ChallengeRow extends NewChallenge {
  usedAt: string | null;
}

export class InMemoryWebAuthnChallengeStore implements WebAuthnChallengeStore {
  private readonly rows = new Map<string, ChallengeRow>();

  async insert(challenge: NewChallenge, now: string): Promise<void> {
    await this.deleteExpired(now);
    this.rows.set(challenge.hash, { ...challenge, usedAt: null });
  }

  async consume(hash: string, purpose: ChallengePurpose, userId: string | null, now: string): Promise<boolean> {
    const row = this.rows.get(hash);
    if (!row || row.usedAt || row.purpose !== purpose || row.userId !== userId || Date.parse(row.expiresAt) <= Date.parse(now)) return false;
    row.usedAt = now;
    return true;
  }

  async deleteExpired(before: string): Promise<number> {
    let count = 0;
    for (const [hash, row] of this.rows) {
      if (Date.parse(row.expiresAt) < Date.parse(before)) {
        this.rows.delete(hash);
        count += 1;
      }
    }
    return count;
  }
}
