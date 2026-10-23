import { ConnectionMetadataReader, MetadataTooLargeError, SchemaSnapshot, isRelationalKind } from "@gptdba/core";

const LOAD_BATCH = 1000;
const OBJECT_PAGE = 5000;

/**
 * Reads one whole collection as a plain snapshot, in batches (a few queries per 1000 tables, not per object). The
 * reads are sequential on purpose: a snapshot reader is one pg client, which must not run overlapping queries.
 * More than `maxColumns` columns is MetadataTooLargeError.
 */
export async function loadSnapshot(reader: ConnectionMetadataReader, collectionId: string, maxColumns: number): Promise<SchemaSnapshot> {
  const opts = { collectionId };
  const schemas = (await reader.listSchemas(opts)).data;
  const objects: SchemaSnapshot["objects"] = [];
  let cursor: string | undefined;
  do {
    const page = await reader.listSchemaObjects({ collectionId, limit: OBJECT_PAGE, ...(cursor === undefined ? {} : { cursor }) });
    objects.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor !== undefined);

  const snapshot: SchemaSnapshot = { schemas, objects, columns: [], primaryKeys: [], foreignKeys: [], indexes: [] };
  const relational = objects.filter((object) => isRelationalKind(object.kind)).map((object) => object.id);
  const seenForeignKeys = new Set<string>();
  for (let start = 0; start < relational.length; start += LOAD_BATCH) {
    const ids = relational.slice(start, start + LOAD_BATCH);
    const columns = await reader.getColumns(ids, opts);
    const primary = await reader.getPrimaryKeys(ids, opts);
    const foreign = await reader.getForeignKeys(ids, opts);
    const indexes = await reader.getIndexes(ids, opts);
    for (const list of Object.values(columns.data)) {
      snapshot.columns.push(...list);
    }
    if (snapshot.columns.length > maxColumns) {
      throw new MetadataTooLargeError(maxColumns);
    }
    for (const list of Object.values(primary.data)) {
      snapshot.primaryKeys.push(...list);
    }
    for (const list of Object.values(foreign.data)) {
      for (const fk of list) {
        if (!seenForeignKeys.has(fk.id)) {
          seenForeignKeys.add(fk.id);
          snapshot.foreignKeys.push(fk);
        }
      }
    }
    for (const list of Object.values(indexes.data)) {
      snapshot.indexes.push(...list);
    }
  }
  return snapshot;
}
