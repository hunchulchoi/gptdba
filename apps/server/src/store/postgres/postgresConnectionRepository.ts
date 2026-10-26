import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import {
  ConflictError,
  ConnectionInput,
  ConnectionPatch,
  ConnectionRecord,
  ConnectionRepository,
  NotFoundError,
  SecretEnvelope,
  SecretVault,
  SecretVaultError,
  AiClassificationSettings,
  SemanticSearchSettings,
  canonicalUuid,
  normalizeConnectionFields,
} from "@gptdba/core";
import { iso, runQuery, tableQualifier, withTransaction } from "./pgSupport";

interface ConnectionRow {
  id: string;
  name: string;
  adapter_id: string;
  host: string;
  port: number;
  database_name: string;
  username: string;
  options: Record<string, unknown>;
  has_password: boolean;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
}

interface SecretRow {
  connection_id: string;
  algorithm: "aes-256-gcm";
  kek_id: string;
  wrapped_dek: Buffer;
  nonce: Buffer;
  ciphertext: Buffer;
  auth_tag: Buffer;
}

const toRecord = (row: ConnectionRow): ConnectionRecord => ({
  id: row.id,
  name: row.name,
  adapterId: row.adapter_id,
  host: row.host,
  port: row.port,
  databaseName: row.database_name,
  username: row.username,
  options: row.options,
  hasPassword: row.has_password,
  createdBy: row.created_by,
  createdAt: iso(row.created_at),
  updatedAt: iso(row.updated_at),
  archivedAt: row.archived_at ? iso(row.archived_at) : null,
});

const toEnvelope = (row: SecretRow): SecretEnvelope => ({ algorithm: row.algorithm, kekId: row.kek_id, wrappedDek: row.wrapped_dek, nonce: row.nonce, ciphertext: row.ciphertext, authTag: row.auth_tag });

const FIELD_COLUMNS: Record<keyof ConnectionInput, string> = { name: "name", adapterId: "adapter_id", host: "host", port: "port", databaseName: "database_name", username: "username", options: "options" };

/** Connections plus their encrypted passwords. The password only ever passes through the SecretVault. */
export class PostgresConnectionRepository implements ConnectionRepository {
  private readonly t: (table: string) => string;
  private readonly select: string;

  constructor(
    private readonly pool: Pool,
    private readonly vault: SecretVault,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
    this.select = `select c.id, c.name, c.adapter_id, c.host, c.port, c.database_name, c.username, c.options, c.created_by, c.created_at, c.updated_at, c.archived_at,
      exists (select 1 from ${this.t("connection_secrets")} s where s.connection_id = c.id) as has_password
      from ${this.t("connections")} c`;
  }

  async create(input: ConnectionInput, ctx: { createdBy: string | null; password?: string }): Promise<ConnectionRecord> {
    const fields = normalizeConnectionFields(input);
    const id = randomUUID();
    const envelope = ctx.password === undefined ? undefined : await this.vault.seal(id, JSON.stringify({ password: ctx.password }));
    try {
      await withTransaction(this.pool, async (client) => {
        await client.query(
          `insert into ${this.t("connections")} (id, name, adapter_id, host, port, database_name, username, options, created_by) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [id, fields.name, fields.adapterId, fields.host, fields.port, fields.databaseName, fields.username, JSON.stringify(fields.options ?? {}), ctx.createdBy],
        );
        if (envelope) {
          await this.putSecret(client, id, envelope);
        }
      });
    } catch (error) {
      throw this.translate(error);
    }
    return (await this.get(id)) as ConnectionRecord;
  }

  async get(rawId: string): Promise<ConnectionRecord | null> {
    const id = canonicalUuid(rawId);
    if (!id) {
      return null;
    }
    const result = await runQuery<ConnectionRow>(this.pool, `${this.select} where c.id = $1`, [id]);
    return result.rows[0] ? toRecord(result.rows[0]) : null;
  }

  async list(options: { ids?: string[]; includeArchived?: boolean } = {}): Promise<ConnectionRecord[]> {
    const ids = options.ids?.map((id) => canonicalUuid(id)).filter((id): id is string => id !== null);
    if (options.ids && ids?.length === 0) {
      return [];
    }
    const result = await runQuery<ConnectionRow>(
      this.pool,
      `${this.select} where ($1::boolean or c.archived_at is null) and ($2::uuid[] is null or c.id = any($2::uuid[])) order by lower(c.name), c.id`,
      [options.includeArchived ?? false, ids ?? null],
    );
    return result.rows.map(toRecord);
  }

  async update(rawId: string, patch: ConnectionPatch, options: { password?: string | null } = {}): Promise<ConnectionRecord> {
    const id = canonicalUuid(rawId); // the secret's AAD is this exact canonical text
    if (!id) {
      throw new NotFoundError("Connection");
    }
    const fields = normalizeConnectionFields(patch);
    const envelope = typeof options.password === "string" ? await this.vault.seal(id, JSON.stringify({ password: options.password })) : undefined;
    try {
      await withTransaction(this.pool, async (client) => {
        const locked = await client.query<{ options: Record<string, unknown> | null }>(`select options from ${this.t("connections")} where id = $1 for update`, [id]);
        if (locked.rowCount === 0) {
          throw new NotFoundError("Connection");
        }
        // Exclusions are owned by PUT /exclusions: an options patch that omits them keeps the stored rules.
        const stored = locked.rows[0].options?.indexExclusions;
        if (fields.options && !("indexExclusions" in fields.options) && stored !== undefined) {
          fields.options = { ...fields.options, indexExclusions: stored };
        }
        // The semantic-search opt-in is owned by setSemanticSearch: an options patch can neither set nor drop it.
        const storedSemantic = locked.rows[0].options?.semanticSearch;
        if (fields.options && storedSemantic !== undefined) {
          fields.options = { ...fields.options, semanticSearch: storedSemantic };
        }
        // Same for the AI classification opt-in (GPTWEB-33): owned by setAiClassification.
        const storedAi = locked.rows[0].options?.aiClassification;
        if (fields.options && storedAi !== undefined) {
          fields.options = { ...fields.options, aiClassification: storedAi };
        }
        const sets: string[] = [];
        const values: unknown[] = [id];
        for (const [key, value] of Object.entries(fields)) {
          if (value === undefined) continue;
          values.push(key === "options" ? JSON.stringify(value) : value);
          sets.push(`${FIELD_COLUMNS[key as keyof ConnectionInput]} = $${values.length}`);
        }
        await client.query(`update ${this.t("connections")} set ${[...sets, "updated_at = now()"].join(", ")} where id = $1`, values);
        if (envelope) {
          await this.putSecret(client, id, envelope);
        } else if (options.password === null) {
          await client.query(`delete from ${this.t("connection_secrets")} where connection_id = $1`, [id]);
        }
      });
    } catch (error) {
      throw this.translate(error);
    }
    return (await this.get(id)) as ConnectionRecord;
  }

  async setSemanticSearch(rawId: string, settings: SemanticSearchSettings): Promise<ConnectionRecord> {
    const id = canonicalUuid(rawId);
    if (!id) {
      throw new NotFoundError("Connection");
    }
    const result = await runQuery(
      this.pool,
      `update ${this.t("connections")} set options = jsonb_set(coalesce(options, '{}'::jsonb), '{semanticSearch}', $2::jsonb), updated_at = now() where id = $1`,
      [id, JSON.stringify({ enabled: settings.enabled, approvedBy: settings.approvedBy, approvedAt: settings.approvedAt })],
    );
    if (result.rowCount === 0) {
      throw new NotFoundError("Connection");
    }
    return (await this.get(id)) as ConnectionRecord;
  }

  async setAiClassification(rawId: string, settings: AiClassificationSettings): Promise<ConnectionRecord> {
    const id = canonicalUuid(rawId);
    if (!id) {
      throw new NotFoundError("Connection");
    }
    const result = await runQuery(
      this.pool,
      `update ${this.t("connections")} set options = jsonb_set(coalesce(options, '{}'::jsonb), '{aiClassification}', $2::jsonb), updated_at = now() where id = $1`,
      [id, JSON.stringify({ enabled: settings.enabled, maxStage: settings.maxStage, approvedBy: settings.approvedBy, approvedAt: settings.approvedAt, ...(settings.paused === true ? { paused: true } : {}) })],
    );
    if (result.rowCount === 0) {
      throw new NotFoundError("Connection");
    }
    return (await this.get(id)) as ConnectionRecord;
  }

  async setAiClassificationPaused(rawId: string, paused: boolean): Promise<boolean> {
    const id = canonicalUuid(rawId);
    if (!id) {
      return false;
    }
    // One statement touches only the flag, so a concurrent change of enabled / maxStage can never be overwritten by a stale copy.
    const result = await runQuery(
      this.pool,
      `update ${this.t("connections")} set options = case when $2::boolean then jsonb_set(options, '{aiClassification,paused}', 'true'::jsonb) else options #- '{aiClassification,paused}' end, updated_at = now()
        where id = $1 and archived_at is null and options -> 'aiClassification' ->> 'enabled' = 'true'`,
      [id, paused],
    );
    return result.rowCount > 0;
  }

  async archive(rawId: string): Promise<ConnectionRecord> {
    const id = canonicalUuid(rawId);
    if (!id) {
      throw new NotFoundError("Connection");
    }
    const result = await runQuery(this.pool, `update ${this.t("connections")} set archived_at = coalesce(archived_at, now()), updated_at = case when archived_at is null then now() else updated_at end where id = $1`, [id]);
    if (result.rowCount === 0) {
      throw new NotFoundError("Connection");
    }
    return (await this.get(id)) as ConnectionRecord;
  }

  async hardDelete(rawId: string): Promise<void> {
    const id = canonicalUuid(rawId);
    if (!id) {
      throw new NotFoundError("Connection");
    }
    const result = await runQuery(this.pool, `delete from ${this.t("connections")} where id = $1`, [id]);
    if (result.rowCount === 0) {
      throw new NotFoundError("Connection");
    }
  }

  async openPassword(rawId: string): Promise<string | null> {
    const id = canonicalUuid(rawId);
    if (!id) {
      throw new NotFoundError("Connection");
    }
    const result = await runQuery<SecretRow & { exists: boolean }>(
      this.pool,
      `select c.id is not null as exists, s.* from ${this.t("connections")} c left join ${this.t("connection_secrets")} s on s.connection_id = c.id where c.id = $1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) {
      throw new NotFoundError("Connection");
    }
    if (!row.kek_id) {
      return null;
    }
    return (JSON.parse(await this.vault.open(id, toEnvelope(row))) as { password: string }).password;
  }

  /**
   * Key rotation: moves every envelope that is not under the current key to it (DEK re-wrap only; ciphertext is
   * untouched). Safe to run repeatedly and while the server is serving.
   * - A row that cannot be re-wrapped (old key gone, corrupt envelope) is reported in `failed`, not retried.
   * - Rows locked by another transaction are skipped (SKIP LOCKED) and RETRIED up to `maxAttempts` passes; whatever
   *   still carries an old key afterwards is counted in `remaining`. Rotation is only complete when `failed` is empty
   *   and `remaining` is 0.
   */
  async rewrapAll(options: { batchSize?: number; maxAttempts?: number; retryDelayMs?: number } = {}): Promise<{ rewrapped: number; failed: string[]; remaining: number }> {
    const batchSize = options.batchSize ?? 100;
    const maxAttempts = options.maxAttempts ?? 10;
    const retryDelayMs = options.retryDelayMs ?? 200;
    let rewrapped = 0;
    const failed = new Set<string>();
    let remaining = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      rewrapped += await this.rewrapPass(batchSize, failed);
      const left = await runQuery<{ connection_id: string }>(this.pool, `select connection_id from ${this.t("connection_secrets")} where kek_id <> $1`, [this.vault.currentKekId]);
      remaining = left.rows.filter((row) => !failed.has(row.connection_id)).length;
      if (remaining === 0 || attempt === maxAttempts) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
    return { rewrapped, failed: [...failed], remaining };
  }

  private async rewrapPass(batchSize: number, failed: Set<string>): Promise<number> {
    let count = 0;
    let after = "00000000-0000-0000-0000-000000000000";
    for (;;) {
      const batch = await withTransaction(this.pool, async (client) => {
        const rows = await client.query<SecretRow>(
          `select * from ${this.t("connection_secrets")} where kek_id <> $1 and connection_id > $2 order by connection_id limit $3 for update skip locked`,
          [this.vault.currentKekId, after, batchSize],
        );
        for (const row of rows.rows) {
          try {
            const next = await this.vault.rewrap(row.connection_id, toEnvelope(row));
            await client.query(`update ${this.t("connection_secrets")} set kek_id = $2, wrapped_dek = $3, rotated_at = now() where connection_id = $1`, [row.connection_id, next.kekId, next.wrappedDek]);
            count += 1;
          } catch (error) {
            if (!(error instanceof SecretVaultError)) {
              throw error;
            }
            failed.add(row.connection_id);
          }
        }
        return rows.rows;
      });
      if (batch.length < batchSize) {
        return count;
      }
      after = batch[batch.length - 1].connection_id;
    }
  }

  private async putSecret(client: PoolClient, id: string, envelope: SecretEnvelope): Promise<void> {
    await client.query(
      `insert into ${this.t("connection_secrets")} (connection_id, algorithm, kek_id, wrapped_dek, nonce, ciphertext, auth_tag)
       values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (connection_id) do update set algorithm = excluded.algorithm, kek_id = excluded.kek_id, wrapped_dek = excluded.wrapped_dek,
         nonce = excluded.nonce, ciphertext = excluded.ciphertext, auth_tag = excluded.auth_tag, rotated_at = now()`,
      [id, envelope.algorithm, envelope.kekId, envelope.wrappedDek, envelope.nonce, envelope.ciphertext, envelope.authTag],
    );
  }

  private translate(error: unknown): unknown {
    // The only unique index a connection write can hit is the active-name one.
    return error instanceof ConflictError ? new ConflictError("A connection with this name already exists") : error;
  }
}
