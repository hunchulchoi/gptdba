import type { AuditEventDto } from "../api/contracts";
import type { AuditEventInput, AuditPage, AuditQuery, AuditStore } from "../ports/auditLog";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Reference AuditStore: ids count up from 1; rows are never changed after append (only retention removes them). */
export class InMemoryAuditStore implements AuditStore {
  private rows: AuditEventDto[] = [];
  private nextId = 1n;

  async append(events: AuditEventInput[]): Promise<void> {
    for (const event of events) {
      this.rows.push(structuredClone({ ...event, id: String(this.nextId) }));
      this.nextId += 1n;
    }
  }

  async list(query: AuditQuery): Promise<AuditPage> {
    const user = query.user === undefined ? undefined : UUID.test(query.user) ? { id: query.user.toLowerCase() } : { login: query.user.toLowerCase() };
    const from = query.from === undefined ? undefined : Date.parse(query.from);
    const to = query.to === undefined ? undefined : Date.parse(query.to);
    const matches = this.rows
      .filter((row) => {
        if (query.cursor !== undefined && BigInt(row.id) >= BigInt(query.cursor)) return false;
        if (user && (user.id ? row.actor.userId !== user.id : row.actor.login?.toLowerCase() !== user.login)) return false;
        if (query.connectionId !== undefined && row.connectionId !== query.connectionId.toLowerCase()) return false;
        if (query.category !== undefined && row.category !== query.category) return false;
        if (query.action !== undefined && row.action !== query.action) return false;
        if (query.outcome !== undefined && row.outcome !== query.outcome) return false;
        const at = Date.parse(row.at);
        if (from !== undefined && at < from) return false;
        if (to !== undefined && at >= to) return false;
        return true;
      })
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));
    const events = matches.slice(0, query.limit).map((row) => structuredClone(row));
    return { events, ...(matches.length > query.limit ? { nextCursor: events[events.length - 1].id } : {}) };
  }

  async purgeBefore(cutoff: string, batchSize = 10_000): Promise<number> {
    const limit = Date.parse(cutoff);
    const victims = new Set(
      this.rows
        .filter((row) => Date.parse(row.at) < limit)
        .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
        .slice(0, batchSize)
        .map((row) => row.id),
    );
    this.rows = this.rows.filter((row) => !victims.has(row.id));
    return victims.size;
  }
}
