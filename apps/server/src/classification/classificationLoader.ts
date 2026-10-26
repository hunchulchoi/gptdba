import {
  CLASSIFICATION_KINDS,
  ClassificationObjectData,
  ColumnMetadata,
  ConnectionRepository,
  MetadataRepository,
  OverlayRepository,
  SchemaObjectKind,
  SourceEvidenceResponse,
  isRelationalKind,
} from "@gptdba/core";
import { dialectFor } from "../services/evidenceService";
import type { ClassificationCandidate, ClassificationExtras, ClassificationLoader, ClassificationSession } from "./classificationWorker";

/** What stages 2 and 3 read from the source database (the evidence service, for the worker). */
export interface ClassificationExtrasSource {
  /** Stored evidence when it is fresh, otherwise extracted now. */
  evidenceFor(connectionId: string, objectId: string, signal: AbortSignal): Promise<SourceEvidenceResponse>;
  /** The raw source text of the object; undefined for kinds without source. It is redacted before it is sent. */
  sourceFor(connectionId: string, objectId: string, signal: AbortSignal): Promise<string | undefined>;
}

export interface MetadataClassificationLoaderDeps {
  metadata: MetadataRepository;
  overlays: OverlayRepository;
  connections: Pick<ConnectionRepository, "get">;
  extras: ClassificationExtrasSource;
  /** Not part of the spec: objects per page when the caller asks for more (default: the caller's limit). */
  pageSize?: number;
}

const byCodePoint = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const lastSegment = (id: string): string => id.slice(id.lastIndexOf(".") + 1);

/**
 * Reads the metadata the classification needs (GPTWEB-33 §3). One session per run: the connection record and every
 * overlay are read once, outside any snapshot; objects are read page by page, each page in ONE snapshot of the collection
 * the session opened on (sequential reads, never a second pool client). Nothing here reads row data.
 */
export class MetadataClassificationLoader implements ClassificationLoader {
  constructor(private readonly deps: MetadataClassificationLoaderDeps) {}

  async open(connectionId: string): Promise<ClassificationSession | undefined> {
    const { metadata, overlays, connections, extras } = this.deps;
    const record = await connections.get(connectionId);
    if (!record || record.archivedAt) {
      return undefined;
    }
    const latest = await metadata.forConnection(connectionId).getLatestCollection();
    if (latest === undefined) {
      return undefined;
    }
    const collectionId = latest.id;
    const dialect = dialectFor(record.adapterId);
    // Sequential, and before any snapshot is opened.
    const objectOverlays = new Map((await overlays.listObjectOverlays(connectionId)).map((entry) => [entry.value.objectId ?? entry.value.tableId, entry.value]));
    const columnOverlays = new Map((await overlays.listColumnOverlays(connectionId)).map((entry) => [entry.value.columnId, entry.value]));
    const relations = new Map<string, { to: string; label: string }[]>();
    for (const { value } of await overlays.listRelations(connectionId)) {
      for (const [from, to] of [[value.sourceTableId, value.targetTableId], [value.targetTableId, value.sourceTableId]] as const) {
        const list = relations.get(from) ?? [];
        list.push({ to, label: value.label });
        relations.set(from, list);
      }
    }
    const pageSize = this.deps.pageSize;

    return {
      collectionId,
      page: async (cursor, limit): Promise<{ items: ClassificationCandidate[]; nextCursor?: string }> => {
        const pin = { collectionId };
        return metadata.forConnection(connectionId).readSnapshot(async (reader) => {
          const schemas = await reader.listSchemas(pin);
          const schemaNames = new Map(schemas.data.map((schema) => [schema.id, schema.name]));
          const page = await reader.listSchemaObjects({ ...pin, kinds: [...CLASSIFICATION_KINDS], limit: pageSize === undefined ? limit : Math.min(limit, pageSize), ...(cursor === undefined ? {} : { cursor }) });
          const ids = page.data.map((object) => object.id);
          const relationalIds = page.data.filter((object) => isRelationalKind(object.kind)).map((object) => object.id);
          const columns = relationalIds.length === 0 ? {} : (await reader.getColumns(relationalIds, pin)).data;
          const primaryKeys = relationalIds.length === 0 ? {} : (await reader.getPrimaryKeys(relationalIds, pin)).data;
          const foreignKeys = relationalIds.length === 0 ? {} : (await reader.getForeignKeys(relationalIds, pin)).data;
          const edges = ids.length === 0 ? [] : (await reader.getDependencies(ids, "both", pin)).data.edges;

          const items = page.data.map((object): ClassificationCandidate => {
            const own: ColumnMetadata[] = [...(columns[object.id] ?? [])].sort((a, b) => a.ordinal - b.ordinal);
            const pkIds = new Set((primaryKeys[object.id] ?? []).flatMap((pk) => pk.columnIds));
            const fks = (foreignKeys[object.id] ?? []).filter((fk) => fk.sourceTableId === object.id); // outgoing only
            const fkIds = new Set(fks.flatMap((fk) => fk.sourceColumnIds));
            const nameOf = new Map(own.map((column) => [column.id, column.name]));
            const uses = [...new Set(edges.filter((edge) => edge.sourceObjectId === object.id).map((edge) => edge.targetObjectId))].sort(byCodePoint);
            const usedBy = [...new Set(edges.filter((edge) => edge.targetObjectId === object.id).map((edge) => edge.sourceObjectId))].sort(byCodePoint);
            const teamDescription = objectOverlays.get(object.id)?.comment;
            const data: ClassificationObjectData = {
              id: object.id,
              kind: object.kind,
              schema: schemaNames.get(object.schemaId) ?? lastSegment(object.schemaId),
              name: object.name,
              ...(object.comment === undefined || object.comment === "" ? {} : { comment: object.comment }),
              ...(teamDescription === undefined || teamDescription === "" ? {} : { teamDescription }),
              columns: own.map((column) => {
                const overlay = columnOverlays.get(column.id);
                const comment = overlay?.comment !== undefined && overlay.comment !== "" ? overlay.comment : column.comment;
                return {
                  name: column.name,
                  type: column.dataType,
                  ...(comment === undefined || comment === "" ? {} : { comment }),
                  ...(pkIds.has(column.id) ? { pk: true } : {}),
                  ...(fkIds.has(column.id) ? { fk: true } : {}),
                  ...(overlay?.sensitiveStatus === "confirmed" ? { sensitive: true } : {}),
                };
              }),
              foreignKeys: fks.map((fk) => ({ to: fk.targetTableId, columns: fk.sourceColumnIds.map((id) => nameOf.get(id) ?? lastSegment(id)) })),
              relations: [...(relations.get(object.id) ?? [])].sort((a, b) => byCodePoint(a.to, b.to) || byCodePoint(a.label, b.label)),
              uses,
              usedBy,
            };
            const hasSource = (["view", "procedure", "function", "package", "trigger"] as SchemaObjectKind[]).includes(object.kind);
            return { data, canEscalate: hasSource || uses.length > 0 || usedBy.length > 0 };
          });
          return { items, ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) };
        });
      },
      extras: async (objectId, stage, signal): Promise<ClassificationExtras> => {
        const response = await extras.evidenceFor(connectionId, objectId, signal);
        const evidence = response.evidence;
        let source: string | undefined;
        if (stage === 3) {
          source = await extras.sourceFor(connectionId, objectId, signal);
        }
        return {
          ...(evidence === undefined ? {} : { evidence: { units: evidence.units } }),
          ...(source === undefined ? {} : { source, dialect }),
          sourceHash: evidence?.sourceHash ?? null,
        };
      },
    };
  }
}
