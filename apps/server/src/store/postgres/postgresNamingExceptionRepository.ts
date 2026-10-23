import type { Pool } from "pg";
import { NamingException, NamingExceptionItem, NamingExceptionRepository, NamingRule, normalizeExceptionItem } from "@gptdba/core";
import { iso, requireUuid, runQuery, tableQualifier, withTransaction } from "./pgSupport";

interface Row {
  connection_id: string;
  column_id: string;
  rule: NamingRule;
  reason: string;
  approved_by: string | null;
  approved_at: Date;
}
const COLUMNS = "connection_id, column_id, rule, reason, approved_by, approved_at";

/** NamingExceptionRepository on `naming_exceptions` (migration 0009). */
export class PostgresNamingExceptionRepository implements NamingExceptionRepository {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async list(connectionId: string): Promise<NamingException[]> {
    requireUuid(connectionId, "Connection");
    // `collate "C"` keeps the order by code point like the in-memory repository.
    const result = await runQuery<Row>(this.pool, `select ${COLUMNS} from ${this.t("naming_exceptions")} where connection_id = $1 order by column_id collate "C", rule`, [connectionId]);
    return result.rows.map(toException);
  }

  async approve(connectionId: string, items: NamingExceptionItem[], approvedBy: string | null): Promise<NamingException[]> {
    requireUuid(connectionId, "Connection");
    const normalized = items.map(normalizeExceptionItem);
    if (approvedBy !== null) {
      requireUuid(approvedBy, "User");
    }
    return withTransaction(this.pool, async (client) => {
      const out: NamingException[] = [];
      for (const item of normalized) {
        const result = await client.query<Row>(
          `insert into ${this.t("naming_exceptions")} (connection_id, column_id, rule, reason, approved_by, approved_at)
           values ($1, $2, $3, $4, $5, now())
           on conflict (connection_id, column_id, rule) do update set reason = excluded.reason, approved_by = excluded.approved_by, approved_at = now()
           returning ${COLUMNS}`,
          [connectionId, item.columnId, item.rule, item.reason, approvedBy],
        );
        out.push(toException(result.rows[0] as Row));
      }
      return out;
    });
  }

  async revoke(connectionId: string, columnId: string, rule: NamingRule): Promise<boolean> {
    requireUuid(connectionId, "Connection");
    const result = await runQuery(this.pool, `delete from ${this.t("naming_exceptions")} where connection_id = $1 and column_id = $2 and rule = $3`, [connectionId, columnId, rule]);
    return result.rowCount > 0;
  }
}

const toException = (row: Row): NamingException => ({
  connectionId: row.connection_id,
  columnId: row.column_id,
  rule: row.rule,
  reason: row.reason,
  approvedBy: row.approved_by,
  approvedAt: iso(row.approved_at),
});
