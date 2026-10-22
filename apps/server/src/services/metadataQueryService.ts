import {
  AuthUser,
  ColumnDto,
  ColumnMetadata,
  ColumnsResponse,
  GraphResponse,
  IndexesResponse,
  KeysResponse,
  MetadataRepository,
  NotFoundError,
  ObjectDetailResponse,
  ObjectOverlayDto,
  ObjectSummaryDto,
  ObjectsResponse,
  OverlayRepository,
  PermissionService,
  SchemaMetadata,
  SchemaObjectKind,
  SchemaObjectMetadata,
  SchemasResponse,
  isRelationalObject,
  isRoutineObject,
} from "@gptdba/core";

export interface MetadataQuery {
  collectionId?: string;
}

export function toObjectDto(object: SchemaObjectMetadata, schemaNames: Map<string, string>): ObjectSummaryDto {
  return {
    id: object.id,
    schemaId: object.schemaId,
    schemaName: schemaNames.get(object.schemaId) ?? "",
    name: object.name,
    kind: object.kind,
    ...(object.comment === undefined ? {} : { comment: object.comment }),
    ...(object.objectStatus === undefined ? {} : { objectStatus: object.objectStatus }),
    ...(isRelationalObject(object) && object.rowCount !== undefined ? { rowCount: object.rowCount } : {}),
    ...(isRelationalObject(object) && object.rowCountAnalyzedAt !== undefined ? { rowCountAnalyzedAt: object.rowCountAnalyzedAt } : {}),
    ...(isRoutineObject(object) && object.signature !== undefined ? { signature: object.signature } : {}),
    ...(object.kind === "trigger" && object.tableId !== undefined ? { tableId: object.tableId } : {}),
  };
}

export const namesOf = (schemas: SchemaMetadata[]): Map<string, string> => new Map(schemas.map((schema) => [schema.id, schema.name]));

/** Reads of collected metadata (GPTWEB-5 §5), confined to one connection and always pinned to one collection. */
export class MetadataQueryService {
  constructor(
    private readonly deps: { metadata: MetadataRepository; overlays: OverlayRepository; permissions: PermissionService },
  ) {}

  private async reader(actor: AuthUser, connectionId: string) {
    await this.deps.permissions.assert(actor.id, connectionId, "read");
    return this.deps.metadata.forConnection(connectionId);
  }

  async schemas(actor: AuthUser, connectionId: string, query: MetadataQuery): Promise<SchemasResponse> {
    const result = await (await this.reader(actor, connectionId)).listSchemas(query);
    return { connectionId, collectionId: result.collectionId, schemas: result.data.map((schema) => ({ id: schema.id, name: schema.name })) };
  }

  async objects(actor: AuthUser, connectionId: string, query: MetadataQuery & { schemaId?: string; kinds?: SchemaObjectKind[]; cursor?: string; limit?: number }): Promise<ObjectsResponse> {
    const reader = await this.reader(actor, connectionId);
    const page = await reader.listSchemaObjects({
      ...(query.collectionId === undefined ? {} : { collectionId: query.collectionId }),
      ...(query.schemaId === undefined ? {} : { schemaId: query.schemaId }),
      ...(query.kinds === undefined ? {} : { kinds: query.kinds }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
      ...(query.limit === undefined ? {} : { limit: query.limit }),
    });
    const schemas = await reader.listSchemas({ collectionId: page.collectionId });
    const names = namesOf(schemas.data);
    return { connectionId, collectionId: page.collectionId, objects: page.data.map((object) => toObjectDto(object, names)), ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }) };
  }

  async object(actor: AuthUser, connectionId: string, objectId: string, query: MetadataQuery): Promise<ObjectDetailResponse> {
    const reader = await this.reader(actor, connectionId);
    const { object, collectionId } = await this.find(reader, objectId, query);
    const schemas = await reader.listSchemas({ collectionId });
    const stored = await this.deps.overlays.getObjectOverlay(connectionId, objectId);
    let overlay: ObjectOverlayDto | null = null;
    if (stored) {
      const value = stored.value;
      overlay = {
        version: stored.version,
        ...(value.usageStatus === undefined ? {} : { usageStatus: value.usageStatus }),
        ...(value.usageStatusSource === undefined ? {} : { usageStatusSource: value.usageStatusSource }),
        ...(value.comment === undefined ? {} : { comment: value.comment }),
        ...(value.note === undefined ? {} : { note: value.note }),
        tags: value.tags ?? [],
        updatedAt: value.updatedAt,
      };
    }
    const effectiveComment = overlay?.comment ?? object.comment;
    return { connectionId, collectionId, object: toObjectDto(object, namesOf(schemas.data)), overlay, ...(effectiveComment === undefined ? {} : { effectiveComment }) };
  }

  async columns(actor: AuthUser, connectionId: string, objectId: string, query: MetadataQuery): Promise<ColumnsResponse> {
    const reader = await this.reader(actor, connectionId);
    const { collectionId } = await this.find(reader, objectId, query);
    const result = await reader.getColumns([objectId], { collectionId });
    const columns: ColumnMetadata[] = result.data[objectId] ?? [];
    const overlays = new Map((await this.deps.overlays.listColumnOverlays(connectionId, objectId)).map((entry) => [entry.value.columnId, entry]));
    const dtos: ColumnDto[] = columns.map((column) => {
      const stored = overlays.get(column.id);
      const overlay = stored
        ? {
            version: stored.version,
            ...(stored.value.comment === undefined ? {} : { comment: stored.value.comment }),
            ...(stored.value.note === undefined ? {} : { note: stored.value.note }),
            personalInfo: stored.value.personalInfo ?? false,
            encrypted: stored.value.encrypted ?? false,
            updatedAt: stored.value.updatedAt,
          }
        : null;
      const effectiveComment = overlay?.comment ?? column.comment;
      return {
        id: column.id,
        name: column.name,
        ordinal: column.ordinal,
        dataType: column.dataType,
        ...(column.defaultValue === undefined ? {} : { defaultValue: column.defaultValue }),
        nullable: column.nullable,
        ...(column.comment === undefined ? {} : { comment: column.comment }),
        overlay,
        ...(effectiveComment === undefined ? {} : { effectiveComment }),
      };
    });
    return { connectionId, collectionId, objectId, columns: dtos };
  }

  async keys(actor: AuthUser, connectionId: string, objectId: string, query: MetadataQuery): Promise<KeysResponse> {
    const reader = await this.reader(actor, connectionId);
    const { collectionId } = await this.find(reader, objectId, query);
    const [primary, foreign] = await Promise.all([reader.getPrimaryKeys([objectId], { collectionId }), reader.getForeignKeys([objectId], { collectionId })]);
    return { connectionId, collectionId, objectId, primaryKeys: primary.data[objectId] ?? [], foreignKeys: foreign.data[objectId] ?? [] };
  }

  async indexes(actor: AuthUser, connectionId: string, objectId: string, query: MetadataQuery): Promise<IndexesResponse> {
    const reader = await this.reader(actor, connectionId);
    const { collectionId } = await this.find(reader, objectId, query);
    const result = await reader.getIndexes([objectId], { collectionId });
    return { connectionId, collectionId, objectId, indexes: result.data[objectId] ?? [] };
  }

  async graphAround(actor: AuthUser, connectionId: string, objectId: string, depth: number, query: MetadataQuery): Promise<GraphResponse> {
    const outer = await this.reader(actor, connectionId);
    return outer.readSnapshot(async (reader) => {
      const { collectionId } = await this.find(reader, objectId, query);
      const result = await reader.getNeighborhood(objectId, depth, { collectionId });
      return { connectionId, collectionId, graph: result.data };
    });
  }

  async graphOfSchema(actor: AuthUser, connectionId: string, schemaId: string, query: MetadataQuery): Promise<GraphResponse> {
    const outer = await this.reader(actor, connectionId);
    return outer.readSnapshot(async (reader) => {
      const schemas = await reader.listSchemas(query);
      if (!schemas.data.some((schema) => schema.id === schemaId)) {
        throw new NotFoundError("Schema", schemaId);
      }
      const result = await reader.getSchemaGraph(schemaId, { collectionId: schemas.collectionId });
      return { connectionId, collectionId: result.collectionId, graph: result.data };
    });
  }

  private async find(reader: ReturnType<MetadataRepository["forConnection"]>, objectId: string, query: MetadataQuery) {
    const result = await reader.getSchemaObject(objectId, query);
    if (!result.data) {
      throw new NotFoundError("Schema object", objectId);
    }
    return { object: result.data, collectionId: result.collectionId };
  }
}
