import type { Pool, PoolClient } from "pg";
import {
  GlossaryChange,
  GlossaryDomainDto,
  GlossaryImportResultDto,
  GlossaryMutation,
  GlossaryRepository,
  GlossaryResponse,
  GlossaryTermDto,
  GlossaryWordDto,
  QueryFailedError,
  applyGlossaryMutation,
  isEmptyChange,
  planGlossaryImport,
  sortGlossary,
} from "@gptdba/core";
import { mapPgError, tableQualifier } from "./pgSupport";

interface WordRow {
  id: string;
  name: string;
  abbreviation: string;
  english_name: string | null;
  description: string | null;
  synonyms: string[];
  is_class_word: boolean;
  version: number;
}
interface DomainRow {
  id: string;
  name: string;
  domain_group: string;
  data_type: string;
  length: number | null;
  scale: number | null;
  description: string | null;
  version: number;
}
interface TermRow {
  id: string;
  name: string;
  column_name: string;
  word_ids: string[];
  domain_id: string | null;
  description: string | null;
  version: number;
}

/**
 * GlossaryRepository on `glossary_*` (migration 0009). Every write runs in one transaction that first locks the single
 * `glossary_meta` row: writers queue up, each one validates against the glossary the previous one left, and the
 * glossary version rises by one per committed change. The consistency rules live in core (`applyGlossaryMutation`,
 * `planGlossaryImport`), the same code the in-memory repository runs.
 */
export class PostgresGlossaryRepository implements GlossaryRepository {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async snapshot(): Promise<GlossaryResponse> {
    const client = await this.connect();
    try {
      await client.query("begin transaction isolation level repeatable read read only");
      const state = await this.load(client);
      await client.query("commit");
      return state;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw mapPgError(error);
    } finally {
      client.release();
    }
  }

  async version(): Promise<number> {
    try {
      const result = await this.pool.query<{ v: string }>(`select glossary_version::text as v from ${this.t("glossary_meta")}`);
      return Number(result.rows[0]?.v ?? 0);
    } catch (error) {
      throw mapPgError(error);
    }
  }

  private async connect(): Promise<PoolClient> {
    try {
      return await this.pool.connect();
    } catch (error) {
      throw new QueryFailedError("app-store", error);
    }
  }

  /** Runs `plan` under the meta lock; a non-empty change is written and the glossary version raised by one. */
  private async write<T>(plan: (state: GlossaryResponse) => { change: GlossaryChange; result: T }): Promise<T> {
    const client = await this.connect();
    let broken = false;
    try {
      await client.query("begin");
      await client.query(`select glossary_version from ${this.t("glossary_meta")} for update`);
      const state = await this.load(client);
      const { change, result } = plan(state);
      if (!isEmptyChange(change)) {
        await this.store(client, change);
        await client.query(`update ${this.t("glossary_meta")} set glossary_version = glossary_version + 1`);
      }
      await client.query("commit");
      return result;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch {
        broken = true;
      }
      throw mapPgError(error);
    } finally {
      client.release(broken);
    }
  }

  private async load(client: PoolClient): Promise<GlossaryResponse> {
    // One client runs one query at a time.
    const words = await client.query<WordRow>(`select id, name, abbreviation, english_name, description, synonyms, is_class_word, version from ${this.t("glossary_words")}`);
    const domains = await client.query<DomainRow>(`select id, name, domain_group, data_type, length, scale, description, version from ${this.t("glossary_domains")}`);
    const terms = await client.query<TermRow>(`select id, name, column_name, word_ids, domain_id, description, version from ${this.t("glossary_terms")}`);
    const meta = await client.query<{ v: string }>(`select glossary_version::text as v from ${this.t("glossary_meta")}`);
    return sortGlossary({ words: words.rows.map(toWord), domains: domains.rows.map(toDomain), terms: terms.rows.map(toTerm), glossaryVersion: Number(meta.rows[0]?.v ?? 0) });
  }

  private async store(client: PoolClient, change: GlossaryChange): Promise<void> {
    if (change.words.upsert.length > 0) {
      await client.query(
        `insert into ${this.t("glossary_words")} (id, name, abbreviation, english_name, description, synonyms, is_class_word, version)
         select id, name, abbreviation, english_name, description, synonyms, is_class_word, version
           from jsonb_to_recordset($1::jsonb) as x(id uuid, name text, abbreviation text, english_name text, description text, synonyms text[], is_class_word boolean, version int)
         on conflict (id) do update set name = excluded.name, abbreviation = excluded.abbreviation, english_name = excluded.english_name,
           description = excluded.description, synonyms = excluded.synonyms, is_class_word = excluded.is_class_word,
           version = excluded.version, updated_at = now()`,
        [JSON.stringify(change.words.upsert.map(wordJson))],
      );
    }
    if (change.domains.upsert.length > 0) {
      await client.query(
        `insert into ${this.t("glossary_domains")} (id, name, domain_group, data_type, length, scale, description, version)
         select id, name, domain_group, data_type, length, scale, description, version
           from jsonb_to_recordset($1::jsonb) as x(id uuid, name text, domain_group text, data_type text, length int, scale int, description text, version int)
         on conflict (id) do update set name = excluded.name, domain_group = excluded.domain_group, data_type = excluded.data_type,
           length = excluded.length, scale = excluded.scale, description = excluded.description,
           version = excluded.version, updated_at = now()`,
        [JSON.stringify(change.domains.upsert.map(domainJson))],
      );
    }
    if (change.terms.upsert.length > 0) {
      await client.query(
        `insert into ${this.t("glossary_terms")} (id, name, column_name, word_ids, domain_id, description, version)
         select id, name, column_name, word_ids, domain_id, description, version
           from jsonb_to_recordset($1::jsonb) as x(id uuid, name text, column_name text, word_ids uuid[], domain_id uuid, description text, version int)
         on conflict (id) do update set name = excluded.name, column_name = excluded.column_name, word_ids = excluded.word_ids,
           domain_id = excluded.domain_id, description = excluded.description, version = excluded.version, updated_at = now()`,
        [JSON.stringify(change.terms.upsert.map(termJson))],
      );
    }
    // Terms first, then words, then domains (a removed domain was already cleared from its terms above).
    if (change.terms.remove.length > 0) {
      await client.query(`delete from ${this.t("glossary_terms")} where id = any($1::uuid[])`, [change.terms.remove]);
    }
    if (change.words.remove.length > 0) {
      await client.query(`delete from ${this.t("glossary_words")} where id = any($1::uuid[])`, [change.words.remove]);
    }
    if (change.domains.remove.length > 0) {
      await client.query(`delete from ${this.t("glossary_domains")} where id = any($1::uuid[])`, [change.domains.remove]);
    }
  }

  private mutate<T>(mutation: GlossaryMutation): Promise<T> {
    return this.write((state) => {
      const { change, result } = applyGlossaryMutation(state, mutation);
      return { change, result: result as T };
    });
  }

  createWord(input: Parameters<GlossaryRepository["createWord"]>[0]): Promise<GlossaryWordDto> {
    return this.mutate({ kind: "word", op: "create", input });
  }
  updateWord(id: string, input: Parameters<GlossaryRepository["updateWord"]>[1], expectedVersion: number): Promise<GlossaryWordDto> {
    return this.mutate({ kind: "word", op: "update", id, input, expectedVersion });
  }
  async deleteWord(id: string, expectedVersion?: number): Promise<void> {
    await this.mutate({ kind: "word", op: "delete", id, ...(expectedVersion === undefined ? {} : { expectedVersion }) });
  }

  createDomain(input: Parameters<GlossaryRepository["createDomain"]>[0]): Promise<GlossaryDomainDto> {
    return this.mutate({ kind: "domain", op: "create", input });
  }
  updateDomain(id: string, input: Parameters<GlossaryRepository["updateDomain"]>[1], expectedVersion: number): Promise<GlossaryDomainDto> {
    return this.mutate({ kind: "domain", op: "update", id, input, expectedVersion });
  }
  async deleteDomain(id: string, expectedVersion?: number): Promise<void> {
    await this.mutate({ kind: "domain", op: "delete", id, ...(expectedVersion === undefined ? {} : { expectedVersion }) });
  }

  createTerm(input: Parameters<GlossaryRepository["createTerm"]>[0]): Promise<GlossaryTermDto> {
    return this.mutate({ kind: "term", op: "create", input });
  }
  updateTerm(id: string, input: Parameters<GlossaryRepository["updateTerm"]>[1], expectedVersion: number): Promise<GlossaryTermDto> {
    return this.mutate({ kind: "term", op: "update", id, input, expectedVersion });
  }
  async deleteTerm(id: string, expectedVersion?: number): Promise<void> {
    await this.mutate({ kind: "term", op: "delete", id, ...(expectedVersion === undefined ? {} : { expectedVersion }) });
  }

  async import(data: Parameters<GlossaryRepository["import"]>[0], options: { mode: "merge" | "replace"; dryRun: boolean }): Promise<GlossaryImportResultDto> {
    if (options.dryRun) {
      const plan = planGlossaryImport(await this.snapshot(), data, options.mode);
      return { dryRun: true, ...plan.result };
    }
    return this.write((state) => {
      const plan = planGlossaryImport(state, data, options.mode);
      return { change: plan.change, result: { dryRun: false, ...plan.result } };
    });
  }
}

const toWord = (row: WordRow): GlossaryWordDto => ({
  id: row.id,
  name: row.name,
  abbreviation: row.abbreviation,
  ...(row.english_name === null ? {} : { englishName: row.english_name }),
  ...(row.description === null ? {} : { description: row.description }),
  synonyms: row.synonyms,
  isClassWord: row.is_class_word,
  version: row.version,
});
const toDomain = (row: DomainRow): GlossaryDomainDto => ({
  id: row.id,
  name: row.name,
  group: row.domain_group,
  dataType: row.data_type,
  ...(row.length === null ? {} : { length: row.length }),
  ...(row.scale === null ? {} : { scale: row.scale }),
  ...(row.description === null ? {} : { description: row.description }),
  version: row.version,
});
const toTerm = (row: TermRow): GlossaryTermDto => ({
  id: row.id,
  name: row.name,
  columnName: row.column_name,
  wordIds: row.word_ids,
  ...(row.domain_id === null ? {} : { domainId: row.domain_id }),
  ...(row.description === null ? {} : { description: row.description }),
  version: row.version,
});

const wordJson = (w: GlossaryWordDto) => ({ id: w.id, name: w.name, abbreviation: w.abbreviation, english_name: w.englishName ?? null, description: w.description ?? null, synonyms: w.synonyms, is_class_word: w.isClassWord, version: w.version });
const domainJson = (d: GlossaryDomainDto) => ({ id: d.id, name: d.name, domain_group: d.group, data_type: d.dataType, length: d.length ?? null, scale: d.scale ?? null, description: d.description ?? null, version: d.version });
const termJson = (t: GlossaryTermDto) => ({ id: t.id, name: t.name, column_name: t.columnName, word_ids: t.wordIds, domain_id: t.domainId ?? null, description: t.description ?? null, version: t.version });
