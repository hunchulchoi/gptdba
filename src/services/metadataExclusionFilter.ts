import { DatabaseMetadata, SchemaObjectMetadata } from "../domain/types";
import { IndexExclusionRules } from "../profiles/databaseProfiles";

export interface MetadataFilterResult {
  metadata: DatabaseMetadata;
  excludedTableCount: number;
}

export function filterMetadataByExclusionRules(
  metadata: DatabaseMetadata,
  rules: IndexExclusionRules,
): MetadataFilterResult {
  const exactIds = new Set(rules.tableIds);
  const patterns = rules.patterns.map((pattern) => new RegExp(pattern));
  const excludedTableIds = new Set(
    metadata.objects
      .filter((table) => exactIds.has(table.id) || patterns.some((pattern) => pattern.test(tableQualifiedName(metadata, table))))
      .map((table) => table.id),
  );

  if (excludedTableIds.size === 0) {
    return { metadata, excludedTableCount: 0 };
  }

  const excludedColumnIds = new Set(
    metadata.columns.filter((column) => excludedTableIds.has(column.tableId)).map((column) => column.id),
  );

  return {
    excludedTableCount: excludedTableIds.size,
    metadata: {
      ...metadata,
      objects: metadata.objects.filter((table) => !excludedTableIds.has(table.id)),
      columns: metadata.columns.filter((column) => !excludedTableIds.has(column.tableId)),
      primaryKeys: metadata.primaryKeys.filter((key) => !excludedTableIds.has(key.tableId)),
      foreignKeys: metadata.foreignKeys.filter(
        (key) => !excludedTableIds.has(key.sourceTableId) && !excludedTableIds.has(key.targetTableId),
      ),
      indexes: metadata.indexes.filter(
        (index) =>
          !excludedTableIds.has(index.tableId) && index.columnIds.every((columnId) => !excludedColumnIds.has(columnId)),
      ),
    },
  };
}

function tableQualifiedName(metadata: DatabaseMetadata, table: SchemaObjectMetadata): string {
  const schema = metadata.schemas.find((candidate) => candidate.id === table.schemaId);
  return schema ? `${schema.name}.${table.name}` : table.name;
}
