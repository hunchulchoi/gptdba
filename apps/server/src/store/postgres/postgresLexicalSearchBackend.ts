import { createHash } from "node:crypto";
import { Client, Pool, PoolClient } from "pg";
import {
  InvalidArgumentError,
  OperationCancelledError,
  OperationContext,
  ScopedSearchQuery,
  SearchBackend,
  SearchBackendCapabilities,
  SearchDocument,
  SearchDocumentRef,
  SearchHit,
  SearchPage,
  SearchReason,
  SchemaObjectKind,
  UnsupportedCapabilityError,
} from "@gptdba/core";
import { UUID_PATTERN, mapPgError, runQuery, tableQualifier } from "./pgSupport";

export interface PostgresLexicalSearchBackendOptions {
  /** Application schema (default `gptdba`). */
  schema?: string;
  /** Documents per upsert statement (default 1000). */
  batchSize?: number;
}

export const DEFAULT_SEARCH_INDEX_BATCH = 1000;
/** More terms than this are ignored (the query text is user input; each term adds predicates). */
const MAX_TERMS = 8;
const COLUMN_SEPARATOR = "\n";
const EXACT_SCORE = { name: 1000, column: 900, tag: 800 } as const;
/** Partial weights per term: a name match outranks a column match, which outranks a tag, which outranks a comment. */
const PARTIAL_WEIGHT = { name: 3, column: 2, tag: 1.5, body: 1 } as const;

/** Escapes `\`, `%` and `_` so user text is matched literally by `ilike ... escape '\'`. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

/** Query terms: whitespace separated, lower-cased, deduplicated, at most MAX_TERMS. */
function termsOf(text: string): string[] {
  return [...new Set(text.toLowerCase().split(/\s+/).filter(Boolean))].slice(0, MAX_TERMS);
}

export function contentHash(doc: SearchDocument): Buffer {
  return createHash("sha256")
    .update(JSON.stringify([doc.objectKind, doc.schemaId, doc.name, doc.text, doc.columns ?? [], doc.tags ?? []]))
    .digest();
}

function throwIfCancelled(ctx: OperationContext | undefined): void {
  if (ctx?.signal?.aborted) {
    throw new OperationCancelledError("search");
  }
}

interface ResultRow {
  connection_id: string;
  collection_id: string;
  object_key: string;
  object_kind: SchemaObjectKind;
  name: string;
  column_text: string;
  tags: string[];
  score: number;
  x_name: boolean;
  x_col: boolean;
  x_tag: boolean;
  [match: `m${number}`]: number;
}

/**
 * SearchBackend on `search_documents` (docs/decisions/gptweb-9-search-detail-ddl.md §1.1). Modes: exact (whole name,
 * column name or tag, case-insensitive) and partial (each whitespace-separated term as a literal substring of name,
 * column names, tags or comment text; the trigram GIN indexes serve the `ilike` candidate filter).
 *
 * The trusted scope is part of the candidate WHERE clause, so unauthorized documents are never scored, ranked or
 * counted toward a page. Ranking: exact (name 1000, column 900, tag 800) or the sum over terms of the best field a
 * term hits (name 3 + term/name length coverage, column 2, tag 1.5, comment 1), whichever is higher; ties break by
 * (connection, object key). The cursor is an offset into that deterministic order.
 */
export class PostgresLexicalSearchBackend implements SearchBackend {
  readonly id = "postgres-lexical";
  readonly capabilities: SearchBackendCapabilities = { modes: ["exact", "partial"] };
  private readonly t: (table: string) => string;
  private readonly batchSize: number;

  constructor(
    private readonly pool: Pool,
    options: PostgresLexicalSearchBackendOptions = {},
  ) {
    this.t = tableQualifier(options.schema);
    this.batchSize = Math.max(1, options.batchSize ?? DEFAULT_SEARCH_INDEX_BATCH);
  }

  async index(docs: SearchDocument[], ctx?: OperationContext): Promise<void> {
    throwIfCancelled(ctx);
    await this.writeTransaction(ctx?.signal, async (client) => {
      for (let i = 0; i < docs.length; i += this.batchSize) {
        await this.upsert(client, docs.slice(i, i + this.batchSize));
        throwIfCancelled(ctx);
      }
    });
  }

  async remove(refs: SearchDocumentRef[], ctx?: OperationContext): Promise<void> {
    throwIfCancelled(ctx);
    const valid = refs.filter((ref) => UUID_PATTERN.test(ref.connectionId));
    if (valid.length === 0) {
      return;
    }
    await runQuery(
      this.pool,
      `delete from ${this.t("search_documents")} d using (select * from unnest($1::uuid[], $2::text[]) as r(connection_id, object_key)) r
        where d.connection_id = r.connection_id and d.object_key = r.object_key`,
      [valid.map((ref) => ref.connectionId), valid.map((ref) => ref.objectId)],
    );
  }

  /** Serializes full replacements and single-document refreshes of one connection, across processes. */
  private async lockConnectionIndex(client: PoolClient, connectionId: string): Promise<void> {
    await client.query(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${this.t("search_index_state")}:${connectionId}`]);
  }

  /**
   * Upserts single documents (an overlay edit) only while the connection's index still reflects `collectionId`, the
   * collection the documents were built from. A newer full index (maybe written by another instance) must not be
   * overwritten with older content: then nothing is written and false is returned.
   */
  async indexIfCurrent(docs: SearchDocument[], collectionId: string, ctx?: OperationContext): Promise<boolean> {
    throwIfCancelled(ctx);
    const connectionIds = new Set(docs.map((doc) => doc.connectionId));
    if (docs.length === 0) {
      return true;
    }
    if (connectionIds.size !== 1 || docs.some((doc) => doc.collectionId !== collectionId)) {
      throw new InvalidArgumentError("Documents must belong to one connection and the given collection");
    }
    const connectionId = docs[0].connectionId;
    if (!UUID_PATTERN.test(connectionId)) {
      throw new InvalidArgumentError("Malformed connection id");
    }
    return this.writeTransaction(ctx?.signal, async (client) => {
      await this.lockConnectionIndex(client, connectionId);
      const state = await client.query<{ collection_id: string }>(`select collection_id from ${this.t("search_index_state")} where connection_id = $1`, [connectionId]);
      if (state.rows[0]?.collection_id !== collectionId) {
        return false;
      }
      for (let i = 0; i < docs.length; i += this.batchSize) {
        await this.upsert(client, docs.slice(i, i + this.batchSize));
        throwIfCancelled(ctx);
      }
      return true;
    });
  }

  /** When each indexed object's document was last written (epoch ms), for repairing refreshes that failed. */
  async documentTimes(connectionId: string): Promise<Map<string, number>> {
    if (!UUID_PATTERN.test(connectionId)) {
      return new Map();
    }
    const result = await runQuery<{ object_key: string; at: Date }>(this.pool, `select object_key, updated_at as at from ${this.t("search_documents")} where connection_id = $1`, [connectionId]);
    return new Map(result.rows.map((row) => [row.object_key, row.at.getTime()]));
  }

  /**
   * The collection the connection's index reflects, or null when it was never indexed. Kept in `search_index_state`
   * (written by `replaceConnection`), so a collection without objects still counts as indexed.
   */
  async indexedCollectionId(connectionId: string): Promise<string | null> {
    if (!UUID_PATTERN.test(connectionId)) {
      return null;
    }
    const result = await runQuery<{ collection_id: string }>(
      this.pool,
      `select collection_id from ${this.t("search_index_state")} where connection_id = $1`,
      [connectionId],
    );
    return result.rows[0]?.collection_id ?? null;
  }

  /**
   * Replaces a connection's whole index with the streamed batches in ONE transaction: every document is upserted with
   * `collectionId`, then every document still pointing at another collection (an object that no longer exists) is
   * deleted. Readers see the old index until the commit.
   */
  async replaceConnection(connectionId: string, collectionId: string, batches: AsyncIterable<SearchDocument[]>, ctx?: OperationContext): Promise<void> {
    throwIfCancelled(ctx);
    if (!UUID_PATTERN.test(connectionId)) {
      throw new InvalidArgumentError("Malformed connection id");
    }
    await this.writeTransaction(ctx?.signal, async (client) => {
      await this.lockConnectionIndex(client, connectionId);
      for await (const batch of batches) {
        throwIfCancelled(ctx);
        for (let i = 0; i < batch.length; i += this.batchSize) {
          const slice = batch.slice(i, i + this.batchSize);
          if (slice.some((doc) => doc.connectionId !== connectionId || doc.collectionId !== collectionId)) {
            throw new InvalidArgumentError("Document does not belong to the connection and collection being indexed");
          }
          await this.upsert(client, slice);
          throwIfCancelled(ctx);
        }
      }
      await client.query(`delete from ${this.t("search_documents")} where connection_id = $1 and collection_id <> $2`, [connectionId, collectionId]);
      throwIfCancelled(ctx);
      await client.query(
        `insert into ${this.t("search_index_state")} (connection_id, collection_id, indexed_at) values ($1, $2, now())
         on conflict (connection_id) do update set collection_id = excluded.collection_id, indexed_at = now()`,
        [connectionId, collectionId],
      );
    });
  }

  /**
   * One transaction on a pooled client. When `signal` aborts, the running statement is cancelled from a separate
   * short connection (a statement blocked on a lock would otherwise keep the client until the lock is released), the
   * signal is checked again right before COMMIT, and an aborted transaction is always rolled back.
   */
  private async writeTransaction<T>(signal: AbortSignal | undefined, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch (error) {
      throw mapPgError(error);
    }
    let broken = false;
    let onAbort: (() => void) | undefined;
    // A cancel travels over another connection and is applied by the server later, possibly after our statement ended.
    let cancelIssued: Promise<void> | undefined;
    try {
      if (signal) {
        const pid = (await client.query("select pg_backend_pid() as pid")).rows[0].pid as number;
        onAbort = () => {
          cancelIssued ??= this.cancelBackend(pid);
        };
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) {
          throw new OperationCancelledError("search");
        }
      }
      await client.query("begin");
      const result = await fn(client);
      if (signal?.aborted) {
        throw new OperationCancelledError("search");
      }
      await client.query("commit");
      return result;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch {
        broken = true;
      }
      throw signal?.aborted ? new OperationCancelledError("search") : mapPgError(error);
    } finally {
      if (onAbort) {
        signal?.removeEventListener("abort", onAbort);
      }
      if (cancelIssued) {
        // Wait until the server has handled the cancel, then drop the backend instead of pooling it: a cancel that
        // lands after the statement ended would otherwise hit whatever the next user of this connection runs.
        await cancelIssued;
        broken = true;
      }
      client.release(broken);
    }
  }

  /** Best effort: asks the server to cancel what `pid` is running, over its own connection (the pool may be exhausted). */
  private async cancelBackend(pid: number): Promise<void> {
    const killer = new Client(this.pool.options);
    killer.on("error", () => undefined);
    try {
      await killer.connect();
      await killer.query("select pg_cancel_backend($1)", [pid]);
    } catch {
      // The statement then ends when the lock or query does; the abort check before COMMIT still rolls back.
    } finally {
      await killer.end().catch(() => undefined);
    }
  }

  private async upsert(client: PoolClient, docs: SearchDocument[]): Promise<void> {
    if (docs.length === 0) {
      return;
    }
    // Last write wins inside one batch (a duplicate key would make the statement touch a row twice).
    const byKey = new Map<string, SearchDocument>();
    for (const doc of docs) {
      byKey.set(`${doc.connectionId}\u0000${doc.objectId}`, doc);
    }
    const payload = [...byKey.values()].map((doc) => ({
      connection_id: doc.connectionId,
      object_key: doc.objectId,
      collection_id: doc.collectionId,
      object_kind: doc.objectKind,
      schema_key: doc.schemaId,
      name: doc.name,
      body: doc.text,
      column_text: (doc.columns ?? []).join(COLUMN_SEPARATOR),
      tags: doc.tags ?? [],
      content_hash: contentHash(doc).toString("hex"),
    }));
    await client.query(
      `insert into ${this.t("search_documents")} (connection_id, object_key, collection_id, object_kind, schema_key, name, body, column_text, tags, content_hash, updated_at)
       select x.connection_id, x.object_key, x.collection_id, x.object_kind, x.schema_key, x.name, x.body, x.column_text, x.tags, decode(x.content_hash, 'hex'), now()
         from jsonb_to_recordset($1::jsonb) as x(connection_id uuid, object_key text, collection_id uuid, object_kind text, schema_key text, name text, body text, column_text text, tags text[], content_hash text)
       on conflict (connection_id, object_key) do update set
         collection_id = excluded.collection_id, object_kind = excluded.object_kind, schema_key = excluded.schema_key, name = excluded.name,
         body = excluded.body, column_text = excluded.column_text, tags = excluded.tags, content_hash = excluded.content_hash, updated_at = now()`,
      [JSON.stringify(payload)],
    );
  }

  async search(query: ScopedSearchQuery, ctx?: OperationContext): Promise<SearchPage> {
    throwIfCancelled(ctx);
    for (const mode of query.modes) {
      if (!this.capabilities.modes.includes(mode)) {
        throw new UnsupportedCapabilityError(this.id, `${mode} search`);
      }
    }
    if (!Number.isInteger(query.limit) || query.limit < 1) {
      throw new InvalidArgumentError("limit must be a positive integer");
    }
    const offset = parseCursor(query.cursor);
    const text = query.text.trim().toLowerCase();
    if (!text) {
      throw new InvalidArgumentError("Search text must not be empty");
    }
    const exact = query.modes.includes("exact");
    const partial = query.modes.includes("partial");
    // A malformed id can match nothing; dropping it keeps the statement from failing on the uuid cast.
    const connectionIds = query.scope.connectionIds.filter((id) => UUID_PATTERN.test(id));
    if ((!exact && !partial) || connectionIds.length === 0) {
      return { hits: [] };
    }

    const params: unknown[] = [connectionIds, query.scope.schemaIds ?? null, query.scope.kinds ?? null];
    const bind = (value: unknown): string => {
      params.push(value);
      return `$${params.length}`;
    };
    const likeEscape = `escape E'\\\\'`;

    const where: string[] = [];
        let x = { name: "false", col: "false", tag: "false" };
    if (exact) {
      const q = bind(text);
      x = {
        name: `(lower(d.name) = ${q})`,
        col: `exists (select 1 from unnest(string_to_array(d.column_text, E'\\n')) c where lower(c) = ${q})`,
        tag: `exists (select 1 from unnest(d.tags) t where lower(t) = ${q})`,
      };
      where.push(x.name, x.col, x.tag);
    }

    const terms = partial ? termsOf(text) : [];
    const matchSelect: string[] = [];
    const partialScore: string[] = ["0"];
    terms.forEach((term, i) => {
      const p = bind(`%${escapeLike(term)}%`);
      const tagLike = `exists (select 1 from unnest(d.tags) t where t ilike ${p} ${likeEscape})`;
      where.push(`d.name ilike ${p} ${likeEscape}`, `d.column_text ilike ${p} ${likeEscape}`, `d.body ilike ${p} ${likeEscape}`, tagLike);
      matchSelect.push(
        `case when d.name ilike ${p} ${likeEscape} then 1 when d.column_text ilike ${p} ${likeEscape} then 2 when ${tagLike} then 3 when d.body ilike ${p} ${likeEscape} then 4 else 0 end as m${i}`,
      );
      const length = Array.from(term).length;
      partialScore.push(
        `case m${i} when 1 then ${PARTIAL_WEIGHT.name} + least(1.0, ${length}::float8 / greatest(char_length(name), 1)) when 2 then ${PARTIAL_WEIGHT.column} when 3 then ${PARTIAL_WEIGHT.tag} when 4 then ${PARTIAL_WEIGHT.body} else 0 end`,
      );
    });

    const limitParam = bind(query.limit + 1);
    const offsetParam = bind(offset);
    const sql = `
      with cand as (
        select d.connection_id, d.collection_id, d.object_key, d.object_kind, d.name, d.column_text, d.tags,
               ${x.name} as x_name, ${x.col} as x_col, ${x.tag} as x_tag${matchSelect.length ? `, ${matchSelect.join(", ")}` : ""}
          from ${this.t("search_documents")} d
         where d.connection_id = any($1::uuid[])
           and ($2::text[] is null or d.schema_key = any($2::text[]))
           and ($3::text[] is null or d.object_kind = any($3::text[]))
           and (${where.join(" or ")})
      ), scored as (
        select *, greatest(case when x_name then ${EXACT_SCORE.name} when x_col then ${EXACT_SCORE.column} when x_tag then ${EXACT_SCORE.tag} else 0 end, ${partialScore.join(" + ")})::float8 as score from cand
      )
      select * from scored where score > 0
       order by score desc, connection_id, object_key collate "C"
       limit ${limitParam} offset ${offsetParam}`;

    const result = await runQuery<ResultRow>(this.pool, sql, params);
    const rows = result.rows.slice(0, query.limit);
    const hits = rows.map((row): SearchHit => ({
      connectionId: row.connection_id,
      collectionId: row.collection_id,
      objectId: row.object_key,
      objectKind: row.object_kind,
      score: Number(row.score),
      reasons: reasonsOf(row, terms, text),
    }));
    return { hits, ...(result.rows.length > query.limit ? { nextCursor: `o:${offset + query.limit}` } : {}) };
  }
}

function reasonsOf(row: ResultRow, terms: string[], exactText: string): SearchReason[] {
  const reasons: SearchReason[] = [];
  const columns = row.column_text === "" ? [] : row.column_text.split(COLUMN_SEPARATOR);
  const push = (mode: SearchReason["mode"], detail: string): void => {
    if (!reasons.some((reason) => reason.mode === mode && reason.detail === detail)) {
      reasons.push({ mode, detail });
    }
  };
  if (row.x_name) {
    push("exact", `name equals "${row.name}"`);
  }
  if (row.x_col) {
    // The statement matched with the database's lower(); the JS lookup only picks the name to show.
    push("exact", `column "${columns.find((column) => column.toLowerCase() === exactText) ?? exactText}"`);
  }
  if (row.x_tag) {
    push("exact", `tag "${row.tags.find((tag) => tag.toLowerCase() === exactText) ?? exactText}"`);
  }
  terms.forEach((term, i) => {
    switch (row[`m${i}`]) {
      case 1:
        push("partial", `name contains "${term}"`);
        break;
      case 2:
        push("partial", `column "${columns.find((column) => column.toLowerCase().includes(term)) ?? term}"`);
        break;
      case 3:
        push("partial", `tag "${row.tags.find((tag) => tag.toLowerCase().includes(term)) ?? term}"`);
        break;
      case 4:
        push("partial", "comment");
        break;
      default:
    }
  });
  return reasons;
}

function parseCursor(cursor: string | undefined): number {
  if (cursor === undefined) {
    return 0;
  }
  const match = /^o:(\d{1,7})$/.exec(cursor);
  if (!match) {
    throw new InvalidArgumentError("Invalid cursor");
  }
  return Number(match[1]);
}
