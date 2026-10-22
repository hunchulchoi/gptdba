import type { Pool } from "pg";
import { FavoriteRepository } from "@gptdba/core";
import { requireUuid, runQuery, tableQualifier } from "./pgSupport";

/** Personal favorites on `user_favorites` (GPTWEB-17 §8.1 decision 3). */
export class PostgresFavoriteRepository implements FavoriteRepository {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async addFavorite(connectionId: string, userId: string, objectId: string): Promise<void> {
    requireUuid(connectionId, "Connection");
    requireUuid(userId, "User");
    await runQuery(this.pool, `insert into ${this.t("user_favorites")} (user_id, connection_id, object_key) values ($1, $2, $3) on conflict do nothing`, [userId, connectionId, objectId]);
  }

  async removeFavorite(connectionId: string, userId: string, objectId: string): Promise<void> {
    requireUuid(connectionId, "Connection");
    requireUuid(userId, "User");
    await runQuery(this.pool, `delete from ${this.t("user_favorites")} where user_id = $1 and connection_id = $2 and object_key = $3`, [userId, connectionId, objectId]);
  }

  async listFavorites(connectionId: string, userId: string): Promise<string[]> {
    requireUuid(connectionId, "Connection");
    requireUuid(userId, "User");
    const result = await runQuery<{ object_key: string }>(
      this.pool,
      `select object_key from ${this.t("user_favorites")} where user_id = $1 and connection_id = $2 order by created_at, object_key`,
      [userId, connectionId],
    );
    return result.rows.map((row) => row.object_key);
  }
}
