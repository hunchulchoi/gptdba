import {
  AuthUser,
  ColumnMetadata,
  ConnectionMetadataReader,
  GlossaryIndex,
  InvalidArgumentError,
  MAX_EXCEPTION_ITEMS,
  MetadataRepository,
  NamingException,
  NamingExceptionRepository,
  NamingExceptionResultDto,
  NamingExceptionWriteDto,
  NamingRule,
  NamingViolationDto,
  NamingViolationsResponse,
  NotFoundError,
  PermissionService,
  TermColumnsResponse,
  UserRepository,
  checkColumnNaming,
  normalizeExceptionItem,
  resolveTermQuery,
  tokenizeForNaming,
} from "@gptdba/core";
import type { RelationalSchemaObjectMetadata } from "@gptdba/core";
import type { GlossaryIndexProvider } from "./glossaryIndexProvider";

export const DEFAULT_NAMING_LIMIT = 100;
export const MAX_NAMING_LIMIT = 500;
export const MAX_TERM_QUERY = 200;
/** Most columns a term lookup returns. */
export const MAX_TERM_COLUMNS = 1000;
const DEFAULT_CACHE_SIZE = 8;
const SCAN_PAGE = 500;
const COLUMN_BATCH = 200;

export type NamingStatusFilter = "open" | "excepted" | "all";

export interface NamingListParams {
  status: NamingStatusFilter;
  rule?: NamingRule;
  severity?: "error" | "warning";
  /** Schema id or exact name. */
  schema?: string;
  cursor?: string;
  limit: number;
  collection?: string;
}

export interface NamingServiceDeps {
  metadata: MetadataRepository;
  permissions: PermissionService;
  users: Pick<UserRepository, "getById">;
  glossary: GlossaryIndexProvider;
  exceptions: NamingExceptionRepository;
  /** How many (collection, glossary version) results stay in memory (default 8). */
  cacheSize?: number;
}

/** One violation of the cached scan, before exceptions are layered on. */
interface Row {
  objectId: string;
  schemaId: string;
  schemaName: string;
  objectName: string;
  columnId: string;
  columnName: string;
  dataType: string;
  ordinal: number;
  rule: NamingRule;
  severity: "error" | "warning";
  message: string;
  suggestion?: string;
}

interface Scan {
  /** Columns checked, per schema. */
  schemas: { id: string; name: string; columns: number }[];
  rows: Row[];
}

const RULE_ORDER: NamingRule[] = ["NON_STANDARD_WORD", "UNKNOWN_WORD", "DOMAIN_MISMATCH", "UNREGISTERED_TERM"];
const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const compareRows = (a: Row, b: Row): number =>
  byCodePoint(a.schemaName, b.schemaName) || byCodePoint(a.objectName, b.objectName) || a.ordinal - b.ordinal || byCodePoint(a.columnId, b.columnId) || RULE_ORDER.indexOf(a.rule) - RULE_ORDER.indexOf(b.rule) || byCodePoint(a.objectId, b.objectId);
type Key = [string, string, number, string, number];
const keyOf = (row: Row): Key => [row.schemaName, row.objectName, row.ordinal, row.columnId, RULE_ORDER.indexOf(row.rule)];
const compareKey = (row: Row, key: Key): number =>
  byCodePoint(row.schemaName, key[0]) || byCodePoint(row.objectName, key[1]) || row.ordinal - key[2] || byCodePoint(row.columnId, key[3]) || RULE_ORDER.indexOf(row.rule) - key[4];
const exceptionKey = (columnId: string, rule: NamingRule): string => JSON.stringify([columnId, rule]);

/**
 * Naming rule checks of one connection (GPTWEB-28 §3-5): the columns of the latest (or a given) collection are checked
 * against the glossary; the violations are kept in a small LRU keyed by (connection, collection, glossary version), so a
 * glossary change or a new collection recomputes and nothing else does. Exceptions are layered on at request time.
 */
export class NamingService {
  private readonly cache = new Map<string, Promise<Scan>>();

  constructor(private readonly deps: NamingServiceDeps) {}

  // ── violations ─────────────────────────────────────────────────────────────
  async list(actor: AuthUser, connectionId: string, params: NamingListParams): Promise<NamingViolationsResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const reader = this.deps.metadata.forConnection(connectionId);
    const collectionId = await this.resolveCollection(reader, params.collection);
    const { version, index } = await this.deps.glossary.current();
    const fingerprint = `${params.status}|${params.rule ?? ""}|${params.severity ?? ""}|${params.schema ?? ""}`;
    const after = params.cursor === undefined ? undefined : decodeCursor(params.cursor, collectionId, version, fingerprint);
    if (index.empty) {
      return { connectionId, collectionId, glossaryVersion: 0, violations: [], summary: { columns: 0, compliant: 0, errors: 0, warnings: 0, excepted: 0 } };
    }

    const scan = await this.scanOf(connectionId, collectionId, version, index, reader);
    const exceptions = new Map((await this.deps.exceptions.list(connectionId)).map((entry) => [exceptionKey(entry.columnId, entry.rule), entry]));
    const inSchema = (schemaId: string, schemaName: string) => params.schema === undefined || schemaId === params.schema || schemaName === params.schema;

    // Summary over the schema scope, independent of status, rule and severity.
    const summary = { columns: 0, compliant: 0, errors: 0, warnings: 0, excepted: 0 };
    for (const schema of scan.schemas) {
      if (inSchema(schema.id, schema.name)) summary.columns += schema.columns;
    }
    const openColumns = new Set<string>();
    const scoped = scan.rows.filter((row) => inSchema(row.schemaId, row.schemaName));
    for (const row of scoped) {
      if (exceptions.has(exceptionKey(row.columnId, row.rule))) {
        summary.excepted += 1;
      } else {
        if (row.severity === "error") summary.errors += 1;
        else summary.warnings += 1;
        openColumns.add(`${row.objectId}\u0000${row.columnId}`);
      }
    }
    summary.compliant = summary.columns - openColumns.size;

    const wanted = scoped.filter((row) => {
      const excepted = exceptions.has(exceptionKey(row.columnId, row.rule));
      return (params.status === "all" || (params.status === "excepted") === excepted) && (params.rule === undefined || row.rule === params.rule) && (params.severity === undefined || row.severity === params.severity);
    });
    let start = 0;
    if (after) {
      start = wanted.findIndex((row) => compareKey(row, after) > 0);
      start = start < 0 ? wanted.length : start;
    }
    const page = wanted.slice(start, start + params.limit);
    const more = start + params.limit < wanted.length;
    const names = await this.approverNames(page.flatMap((row) => exceptions.get(exceptionKey(row.columnId, row.rule))?.approvedBy ?? []));
    return {
      connectionId,
      collectionId,
      glossaryVersion: version,
      violations: page.map((row) => toDto(row, exceptions.get(exceptionKey(row.columnId, row.rule)), names)),
      summary,
      ...(more && page.length > 0 ? { nextCursor: encodeCursor(collectionId, version, fingerprint, keyOf(page[page.length - 1])) } : {}),
    };
  }

  private async resolveCollection(reader: ConnectionMetadataReader, requested: string | undefined): Promise<string> {
    if (requested !== undefined) {
      return (await reader.listSchemas({ collectionId: requested })).collectionId; // NotFoundError for a collection that is not this connection's
    }
    const latest = await reader.getLatestCollection();
    if (!latest) {
      throw new NotFoundError("Collection", "latest");
    }
    return latest.id;
  }

  private scanOf(connectionId: string, collectionId: string, version: number, index: GlossaryIndex, reader: ConnectionMetadataReader): Promise<Scan> {
    const key = `${connectionId}:${collectionId}:${version}`;
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const scan = this.scan(reader, collectionId, index);
    this.cache.set(key, scan);
    scan.catch(() => this.cache.delete(key));
    while (this.cache.size > (this.deps.cacheSize ?? DEFAULT_CACHE_SIZE)) {
      this.cache.delete(this.cache.keys().next().value as string);
    }
    return scan;
  }

  private async scan(reader: ConnectionMetadataReader, collectionId: string, index: GlossaryIndex): Promise<Scan> {
    const schemas = new Map<string, { id: string; name: string; columns: number }>();
    const rows: Row[] = [];
    await this.forEachColumn(reader, collectionId, (object, schemaName, column) => {
      const schema = schemas.get(object.schemaId) ?? { id: object.schemaId, name: schemaName, columns: 0 };
      schema.columns += 1;
      schemas.set(object.schemaId, schema);
      for (const finding of checkColumnNaming({ name: column.name, dataType: column.dataType }, index)) {
        rows.push({
          objectId: object.id,
          schemaId: object.schemaId,
          schemaName,
          objectName: object.name,
          columnId: column.id,
          columnName: column.name,
          dataType: column.dataType,
          ordinal: column.ordinal,
          rule: finding.rule,
          severity: finding.severity,
          message: finding.message,
          ...(finding.suggestion === undefined ? {} : { suggestion: finding.suggestion }),
        });
      }
    });
    return { schemas: [...schemas.values()], rows: rows.sort(compareRows) };
  }

  /** Every column of every table and view of the collection, a page of objects at a time. */
  private async forEachColumn(reader: ConnectionMetadataReader, collectionId: string, visit: (object: RelationalSchemaObjectMetadata, schemaName: string, column: ColumnMetadata) => boolean | void): Promise<void> {
    const schemaNames = new Map((await reader.listSchemas({ collectionId })).data.map((schema) => [schema.id, schema.name]));
    let cursor: string | undefined;
    do {
      const page = await reader.listRelationalObjects({ collectionId, limit: SCAN_PAGE, ...(cursor === undefined ? {} : { cursor }) });
      for (let at = 0; at < page.data.length; at += COLUMN_BATCH) {
        const batch = page.data.slice(at, at + COLUMN_BATCH);
        const columns = (await reader.getColumns(batch.map((object) => object.id), { collectionId })).data;
        for (const object of batch) {
          for (const column of columns[object.id] ?? []) {
            if (visit(object, schemaNames.get(object.schemaId) ?? "", column) === false) return;
          }
        }
      }
      cursor = page.nextCursor;
    } while (cursor);
  }

  private async approverNames(ids: string[]): Promise<Map<string, string | null>> {
    const names = new Map<string, string | null>();
    await Promise.all(
      [...new Set(ids)].map(async (id) => {
        const user = await this.deps.users.getById(id).catch(() => null);
        names.set(id, user ? user.displayName : null);
      }),
    );
    return names;
  }

  // ── exceptions ─────────────────────────────────────────────────────────────
  /** Approves violations of the latest collection as exceptions. Only a violation that exists now can be excepted. */
  async approve(actor: AuthUser, connectionId: string, body: NamingExceptionWriteDto): Promise<NamingExceptionResultDto> {
    await this.deps.permissions.assert(actor.id, connectionId, "admin");
    const items = body?.items;
    if (!Array.isArray(items) || items.length === 0) {
      throw new InvalidArgumentError("items must be a non-empty list");
    }
    if (items.length > MAX_EXCEPTION_ITEMS) {
      throw new InvalidArgumentError(`At most ${MAX_EXCEPTION_ITEMS} items are allowed`);
    }
    const normalized = items.map(normalizeExceptionItem);
    const reader = this.deps.metadata.forConnection(connectionId);
    const collectionId = await this.resolveCollection(reader, undefined);
    const { version, index } = await this.deps.glossary.current();
    if (index.empty) {
      throw new InvalidArgumentError("The glossary is empty: there is nothing to make an exception to");
    }
    const scan = await this.scanOf(connectionId, collectionId, version, index, reader);
    const current = new Set(scan.rows.map((row) => exceptionKey(row.columnId, row.rule)));
    const missing = normalized.find((item) => !current.has(exceptionKey(item.columnId, item.rule)));
    if (missing) {
      throw new InvalidArgumentError(`Column ${missing.columnId.slice(0, 200)} has no current ${missing.rule} violation`);
    }
    const stored = await this.deps.exceptions.approve(connectionId, normalized, actor.id);
    return { items: stored.map((entry) => ({ columnId: entry.columnId, rule: entry.rule, exception: { reason: entry.reason, approvedBy: { id: actor.id, displayName: actor.displayName }, approvedAt: entry.approvedAt } })) };
  }

  async revoke(actor: AuthUser, connectionId: string, columnId: string, rule: NamingRule): Promise<void> {
    await this.deps.permissions.assert(actor.id, connectionId, "admin");
    if (!(await this.deps.exceptions.revoke(connectionId, columnId, rule))) {
      throw new NotFoundError("Naming exception");
    }
  }

  // ── term -> columns ────────────────────────────────────────────────────────
  async termColumns(actor: AuthUser, connectionId: string, term: string, collection?: string): Promise<TermColumnsResponse> {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const reader = this.deps.metadata.forConnection(connectionId);
    const collectionId = await this.resolveCollection(reader, collection);
    const { index } = await this.deps.glossary.current();
    const resolved = resolveTermQuery(index, term);
    const columns: TermColumnsResponse["columns"] = [];
    if (resolved.length > 0) {
      const physical = new Set(resolved.filter((entry) => entry.kind === "term").map((entry) => entry.physical));
      const abbreviations = new Set(resolved.filter((entry) => entry.kind === "word").map((entry) => entry.physical));
      const found: { object: RelationalSchemaObjectMetadata; schemaName: string; column: ColumnMetadata }[] = [];
      await this.forEachColumn(reader, collectionId, (object, schemaName, column) => {
        if (matchesTerm(column.name, physical, abbreviations)) found.push({ object, schemaName, column });
      });
      found.sort((a, b) => byCodePoint(a.schemaName, b.schemaName) || byCodePoint(a.object.name, b.object.name) || a.column.ordinal - b.column.ordinal || byCodePoint(a.column.id, b.column.id));
      for (const { object, schemaName, column } of found.slice(0, MAX_TERM_COLUMNS)) {
        columns.push({ objectId: object.id, schemaName, objectName: object.name, columnId: column.id, columnName: column.name, dataType: column.dataType });
      }
    }
    return { connectionId, collectionId, resolved, columns };
  }
}

/** A term's column name matches when the column's name (digits after a word are a serial) equals it; a word matches any column that has it as a name part. */
function matchesTerm(columnName: string, columnNames: Set<string>, abbreviations: Set<string>): boolean {
  const tokens = tokenizeForNaming(columnName);
  if (tokens.length === 0) return false;
  if (columnNames.size > 0) {
    const full = tokens.join("_");
    const stripped = tokens.map((token) => token.replace(/(?<=[^0-9])\d+$/, "")).join("_");
    if (columnNames.has(full) || columnNames.has(stripped)) return true;
  }
  return abbreviations.size > 0 && tokens.some((token) => abbreviations.has(token) || abbreviations.has(token.replace(/(?<=[^0-9])\d+$/, "")));
}

function toDto(row: Row, exception: NamingException | undefined, names: Map<string, string | null>): NamingViolationDto {
  const approver = exception?.approvedBy ?? null;
  const displayName = approver === null ? null : (names.get(approver) ?? null);
  return {
    objectId: row.objectId,
    schemaName: row.schemaName,
    objectName: row.objectName,
    columnId: row.columnId,
    columnName: row.columnName,
    dataType: row.dataType,
    rule: row.rule,
    severity: row.severity,
    message: row.message,
    ...(row.suggestion === undefined ? {} : { suggestion: row.suggestion }),
    ...(exception ? { exception: { reason: exception.reason, approvedBy: approver !== null && displayName !== null ? { id: approver, displayName } : null, approvedAt: exception.approvedAt } } : {}),
  };
}

function encodeCursor(collectionId: string, version: number, fingerprint: string, key: Key): string {
  return Buffer.from(JSON.stringify({ v: 1, c: collectionId, g: version, f: fingerprint, k: key }), "utf8").toString("base64url");
}

function decodeCursor(cursor: string, collectionId: string, version: number, fingerprint: string): Key {
  let parsed: { v?: unknown; c?: unknown; g?: unknown; f?: unknown; k?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidArgumentError("Invalid cursor");
  }
  const key = parsed.k;
  if (parsed.v !== 1 || !Array.isArray(key) || key.length !== 5 || typeof key[0] !== "string" || typeof key[1] !== "string" || typeof key[2] !== "number" || typeof key[3] !== "string" || typeof key[4] !== "number") {
    throw new InvalidArgumentError("Invalid cursor");
  }
  if (parsed.c !== collectionId || parsed.g !== version || parsed.f !== fingerprint) {
    throw new InvalidArgumentError("The cursor belongs to a different collection, glossary version or filter");
  }
  return key as Key;
}
