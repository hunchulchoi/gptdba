import type { NamingRule } from "../api/contracts";
import { NamingException, NamingExceptionItem, NamingExceptionRepository, normalizeExceptionItem } from "../ports/namingExceptionRepository";

/** Reference implementation of NamingExceptionRepository (tests, local development). */
export class InMemoryNamingExceptionRepository implements NamingExceptionRepository {
  private readonly items = new Map<string, NamingException>();
  private clock = 0;

  private key(connectionId: string, columnId: string, rule: NamingRule): string {
    return JSON.stringify([connectionId, columnId, rule]);
  }

  async list(connectionId: string): Promise<NamingException[]> {
    return [...this.items.values()]
      .filter((item) => item.connectionId === connectionId)
      .sort((a, b) => (a.columnId < b.columnId ? -1 : a.columnId > b.columnId ? 1 : a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0))
      .map((item) => ({ ...item }));
  }

  async approve(connectionId: string, items: NamingExceptionItem[], approvedBy: string | null): Promise<NamingException[]> {
    const normalized = items.map(normalizeExceptionItem); // validates everything before anything is stored
    this.clock = Math.max(this.clock + 1, Date.now());
    const approvedAt = new Date(this.clock).toISOString();
    return normalized.map((item) => {
      const stored: NamingException = { connectionId, ...item, approvedBy, approvedAt };
      this.items.set(this.key(connectionId, item.columnId, item.rule), stored);
      return { ...stored };
    });
  }

  async revoke(connectionId: string, columnId: string, rule: NamingRule): Promise<boolean> {
    return this.items.delete(this.key(connectionId, columnId, rule));
  }
}
