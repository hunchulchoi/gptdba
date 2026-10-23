import {
  AdapterRegistry,
  AuthUser,
  ColumnMetadata,
  ConnectionMetadataReader,
  DefinitionExportFormat,
  DefinitionExportInput,
  DefinitionObjectRef,
  ForeignKeyMetadata,
  IndexMetadata,
  MAX_EXPORT_COLUMNS,
  MAX_EXPORT_OBJECTS,
  MetadataRepository,
  NotFoundError,
  ObjectDependencyMetadata,
  OverlayRelation,
  OverlayRepository,
  PermissionService,
  PrimaryKeyMetadata,
  SchemaObjectKind,
  SchemaObjectMetadata,
  buildDefinitionDocument,
  renderDefinitionMarkdown,
} from "@gptdba/core";
import { HttpApiError } from "../http/httpError";
import { BusyError, Semaphore } from "../http/semaphore";
import { renderDefinitionXlsx } from "./definitionXlsx";
import { toColumnOverlayDto, toObjectOverlayDto } from "./overlayDto";

const CHUNK = 200;
const PAGE = 1000;

export interface DefinitionExportQuery {
  format: DefinitionExportFormat;
  schemaId?: string;
  objectIds?: string[];
  kinds?: SchemaObjectKind[];
  collectionId?: string;
}

export interface DefinitionExportFile {
  body: Buffer | string;
  contentType: string;
  /** `attachment; filename="gptdba-export.<ext>"; filename*=UTF-8''<connection>-<scope>-<YYYYMMDD>.<ext>` */
  contentDisposition: string;
}

export interface DefinitionExportDeps {
  metadata: MetadataRepository;
  overlays: OverlayRepository;
  permissions: PermissionService;
  connections: { get(connectionId: string): Promise<{ name: string; adapterId: string } | null> };
  adapters?: AdapterRegistry;
  maxObjects?: number;
  maxColumns?: number;
  /** Exports generated at once (default 2); further requests wait `waitMs` (default 2000) and then get 503 BUSY. */
  maxConcurrent?: number;
  waitMs?: number;
  now?: () => Date;
}

const chunks = <T>(items: T[], size = CHUNK): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
};
const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** Splits an `objects` value on commas that are outside parentheses (routine ids carry their signature: `function:s.f(integer,text)`). */
export function splitObjectIds(value: string): string[] {
  const ids: string[] = [];
  let depth = 0;
  let current = "";
  for (const char of value) {
    if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth = Math.max(0, depth - 1);
    }
    if (char === "," && depth === 0) {
      ids.push(current);
      current = "";
    } else {
      current += char;
    }
  }
  ids.push(current);
  return ids.filter((id) => id !== "");
}

/** Header-safe file name part: no control characters, quotes, separators or path characters; at most 80 characters. */
export function safeFilePart(value: string): string {
  const cleaned = Array.from(value.replace(/[\u0000-\u001F\u007F"<>:/\\|?*;,%]+/g, "_").trim())
    .slice(0, 80)
    .join("");
  return cleaned === "" ? "export" : cleaned;
}

/** RFC 5987 `attr-char` encoding: everything outside `A-Za-z0-9!#$&+-.^_`|~` is percent-encoded, and `'()*!` too to keep it plain. */
const rfc5987 = (value: string): string => encodeURIComponent(value).replace(/['()*!]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

export function contentDisposition(extension: string, utf8Name: string): string {
  return `attachment; filename="gptdba-export.${extension}"; filename*=UTF-8''${rfc5987(`${utf8Name}.${extension}`)}`;
}

const tooLarge = (what: string): HttpApiError =>
  new HttpApiError(413, "EXPORT_TOO_LARGE", `The export has too many ${what}. Narrow it to a schema, a kind or a list of objects.`);

/** Table definition export (GPTWEB-24): reads one pinned snapshot, builds the document, renders xlsx or Markdown. */
export class DefinitionExportService {
  private readonly gate: Semaphore;

  constructor(private readonly deps: DefinitionExportDeps) {
    this.gate = new Semaphore(deps.maxConcurrent ?? 2);
  }

  async export(actor: AuthUser, connectionId: string, query: DefinitionExportQuery): Promise<DefinitionExportFile> {
    // Permission and the connection record come first (strangers must not use a slot, and the record is read BEFORE
    // the snapshot: inside it the pool client is held and a second client from a small pool can deadlock).
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    const record = await this.deps.connections.get(connectionId);
    if (record === null) {
      throw new NotFoundError("Connection", connectionId);
    }
    try {
      return await this.gate.run(() => this.generate(actor, connectionId, record, query), this.deps.waitMs ?? 2000);
    } catch (error) {
      if (error instanceof BusyError) {
        throw new HttpApiError(503, "BUSY", "Too many exports are being generated; try again shortly");
      }
      throw error;
    }
  }

  private async generate(actor: AuthUser, connectionId: string, record: { name: string; adapterId: string }, query: DefinitionExportQuery): Promise<DefinitionExportFile> {
    const maxObjects = this.deps.maxObjects ?? MAX_EXPORT_OBJECTS;
    const maxColumns = this.deps.maxColumns ?? MAX_EXPORT_COLUMNS;

    // Team overlays are read outside the snapshot (a second pool client inside it can deadlock a small pool).
    const [objectOverlays, columnOverlays, relations] = await Promise.all([
      this.deps.overlays.listObjectOverlays(connectionId),
      this.deps.overlays.listColumnOverlays(connectionId),
      this.deps.overlays.listRelations(connectionId, { relationType: "virtual_fk" }),
    ]);

    const data = await this.deps.metadata.forConnection(connectionId).readSnapshot((reader) => this.read(reader, query, maxObjects, maxColumns, relations.map((entry) => entry.value)));

    const exportedAt = (this.deps.now?.() ?? new Date()).toISOString();
    const objectIds = new Set(data.objects.map((object) => object.id));
    const input: DefinitionExportInput = {
      connectionName: record.name,
      databaseKind: record.adapterId,
      collection: data.collection,
      exportedBy: actor.displayName.trim() === "" ? actor.login : actor.displayName,
      exportedAt,
      scope: data.scope,
      schemas: data.schemas,
      objects: data.objects,
      missingObjectCount: data.missing,
      columns: data.columns,
      primaryKeys: data.primaryKeys,
      foreignKeys: data.foreignKeys,
      indexes: data.indexes,
      references: data.references,
      ...(data.dependencies === undefined ? {} : { dependencies: data.dependencies }),
      objectOverlays: Object.fromEntries(objectOverlays.filter((entry) => objectIds.has(entry.value.objectId ?? entry.value.tableId)).map((entry) => [entry.value.objectId ?? entry.value.tableId, toObjectOverlayDto(entry)])),
      columnOverlays: Object.fromEntries(columnOverlays.map((entry) => [entry.value.columnId, toColumnOverlayDto(entry)])),
      relations: relations.filter((entry) => objectIds.has(entry.value.sourceTableId)).map((entry) => entry.value),
    };
    const document = buildDefinitionDocument(input);

    const date = exportedAt.slice(0, 10).replace(/-/g, "");
    const scopeName = query.objectIds !== undefined ? "선택" : data.schemaName ?? "전체";
    const name = `${safeFilePart(record.name)}-${safeFilePart(scopeName)}-${date}`;
    if (query.format === "xlsx") {
      return { body: await renderDefinitionXlsx(document), contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", contentDisposition: contentDisposition("xlsx", name) };
    }
    return { body: renderDefinitionMarkdown(document), contentType: "text/markdown; charset=utf-8", contentDisposition: contentDisposition("md", name) };
  }

  private async read(reader: ConnectionMetadataReader, query: DefinitionExportQuery, maxObjects: number, maxColumns: number, relations: OverlayRelation[]) {
    const schemas = await reader.listSchemas(query.collectionId === undefined ? {} : { collectionId: query.collectionId });
    const pinned = { collectionId: schemas.collectionId };
    const kindFilter = query.kinds === undefined ? undefined : new Set(query.kinds);

    // ── scope ─────────────────────────────────────────────────────────────────────────────────────────────────
    let objects: SchemaObjectMetadata[] = [];
    let missing = 0;
    let scope = "연결 전체";
    let schemaName: string | undefined;
    if (query.objectIds !== undefined) {
      const wanted = [...new Set(query.objectIds)];
      const found = new Map<string, SchemaObjectMetadata>();
      for (const part of chunks(wanted)) {
        for (const object of (await reader.getSchemaObjects(part, pinned)).data) {
          found.set(object.id, object);
        }
      }
      missing = wanted.length - found.size;
      objects = [...found.values()].filter((object) => kindFilter === undefined || kindFilter.has(object.kind));
      scope = `선택한 객체 ${wanted.length}개`;
      if (objects.length > maxObjects) {
        throw tooLarge("objects");
      }
    } else {
      if (query.schemaId !== undefined) {
        const schema = schemas.data.find((candidate) => candidate.id === query.schemaId);
        if (schema === undefined) {
          throw new NotFoundError("Schema", query.schemaId);
        }
        schemaName = schema.name;
        scope = `스키마 ${schema.name}`;
      }
      let cursor: string | undefined;
      do {
        const page = await reader.listSchemaObjects({
          ...pinned,
          limit: PAGE,
          ...(cursor === undefined ? {} : { cursor }),
          ...(query.schemaId === undefined ? {} : { schemaId: query.schemaId }),
          ...(query.kinds === undefined ? {} : { kinds: query.kinds }),
        });
        objects.push(...page.data);
        if (objects.length > maxObjects) {
          throw tooLarge("objects");
        }
        cursor = page.nextCursor;
      } while (cursor !== undefined);
    }
    if (query.kinds !== undefined) {
      scope += ` (종류: ${[...query.kinds].sort(byCodePoint).join(", ")})`;
    }

    // ── relational details ────────────────────────────────────────────────────────────────────────────────────
    const relationalIds = objects.filter((object) => object.kind === "table" || object.kind === "view").map((object) => object.id).sort(byCodePoint);
    const columns: Record<string, ColumnMetadata[]> = {};
    const primaryKeys: Record<string, PrimaryKeyMetadata[]> = {};
    const foreignKeys: Record<string, ForeignKeyMetadata[]> = {};
    const indexes: Record<string, IndexMetadata[]> = {};
    let columnCount = 0;
    for (const part of chunks(relationalIds)) {
      const read = await reader.getColumns(part, pinned);
      for (const [id, list] of Object.entries(read.data)) {
        columnCount += list.length;
        if (columnCount > maxColumns) {
          throw tooLarge("columns");
        }
        columns[id] = list;
      }
      Object.assign(primaryKeys, (await reader.getPrimaryKeys(part, pinned)).data);
      Object.assign(foreignKeys, (await reader.getForeignKeys(part, pinned)).data);
      Object.assign(indexes, (await reader.getIndexes(part, pinned)).data);
    }

    let dependencies: { edges: ObjectDependencyMetadata[] } | undefined;
    if (relationalIds.length > 0) {
      const edges: ObjectDependencyMetadata[] = [];
      let collected = false;
      for (const part of chunks(relationalIds)) {
        const read = await reader.getDependencies(part, "in", pinned);
        collected = read.data.collected;
        edges.push(...read.data.edges);
      }
      dependencies = collected ? { edges } : undefined;
    }

    // ── names of things the keys and dependencies point at, when they are outside the export ──────────────────────
    const inScope = new Set(objects.map((object) => object.id));
    const schemaNames = new Map(schemas.data.map((schema) => [schema.id, schema.name]));
    const wantedObjects = new Set<string>();
    const wantedColumns = new Set<string>();
    for (const list of Object.values(foreignKeys)) {
      for (const fk of list) {
        wantedObjects.add(fk.targetTableId);
        fk.targetColumnIds.forEach((id) => wantedColumns.add(id));
      }
    }
    for (const relation of relations) {
      if (inScope.has(relation.sourceTableId)) {
        wantedObjects.add(relation.targetTableId);
        if (relation.targetColumnId !== undefined) {
          wantedColumns.add(relation.targetColumnId);
        }
      }
    }
    for (const edge of dependencies?.edges ?? []) {
      wantedObjects.add(edge.sourceObjectId);
    }
    const references: DefinitionExportInput["references"] = { objects: {}, columns: {} };
    const outside = [...wantedObjects].filter((id) => !inScope.has(id)).sort(byCodePoint);
    const refObjects: SchemaObjectMetadata[] = [];
    for (const part of chunks(outside)) {
      refObjects.push(...(await reader.getSchemaObjects(part, pinned)).data);
    }
    for (const object of refObjects) {
      references.objects[object.id] = { schemaName: schemaNames.get(object.schemaId) ?? "", name: object.name, kind: object.kind } satisfies DefinitionObjectRef;
    }
    // Only the FK / virtual-FK target tables that still have unresolved column ids are read (never dependency
    // sources, which need just their names), and those reads count toward the same column cap.
    const known = new Set(Object.values(columns).flat().map((column) => column.id));
    const unresolvedByTarget = new Map<string, Set<string>>();
    const want = (tableId: string, columnId: string): void => {
      if (!known.has(columnId)) {
        unresolvedByTarget.set(tableId, (unresolvedByTarget.get(tableId) ?? new Set()).add(columnId));
      }
    };
    for (const list of Object.values(foreignKeys)) {
      for (const fk of list) {
        fk.targetColumnIds.forEach((id) => want(fk.targetTableId, id));
      }
    }
    for (const relation of relations) {
      if (inScope.has(relation.sourceTableId) && relation.targetColumnId !== undefined) {
        want(relation.targetTableId, relation.targetColumnId);
      }
    }
    const needColumnsOf = refObjects.filter((object) => (object.kind === "table" || object.kind === "view") && unresolvedByTarget.has(object.id)).map((object) => object.id).sort(byCodePoint);
    for (const part of chunks(needColumnsOf)) {
      for (const list of Object.values((await reader.getColumns(part, pinned)).data)) {
        columnCount += list.length;
        if (columnCount > maxColumns) {
          throw tooLarge("columns");
        }
        for (const column of list) {
          references.columns[column.id] = column.name;
        }
      }
    }

    const run = (await reader.listCollections()).find((candidate) => candidate.id === schemas.collectionId);
    return {
      schemas: schemas.data,
      objects,
      missing,
      scope,
      schemaName,
      collection: { id: schemas.collectionId, startedAt: run?.startedAt ?? "", ...(run?.completedAt === undefined ? {} : { completedAt: run.completedAt }) },
      columns,
      primaryKeys,
      foreignKeys,
      indexes,
      references,
      dependencies,
    };
  }
}
