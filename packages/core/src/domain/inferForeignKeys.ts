import { ColumnMetadata, ForeignKeyMetadata, RelationalSchemaObjectMetadata } from "./types";

/**
 * Convention-based FK guess for a schema that declares no foreign keys: `<name>_id` / `<name>Id` columns point at the
 * table `<name>` (singular or plural) column `id`. Shared by every MetadataRepository so graphs agree.
 */
export function inferSchemaForeignKeys(tables: RelationalSchemaObjectMetadata[], columns: ColumnMetadata[]): ForeignKeyMetadata[] {
  const tablesByName = new Map(tables.map((table) => [normalizeTableName(table.name), table]));
  const columnsByTable = new Map<string, ColumnMetadata[]>();
  for (const column of columns) {
    columnsByTable.set(column.tableId, [...(columnsByTable.get(column.tableId) ?? []), column]);
  }

  const edges = new Map<string, ForeignKeyMetadata>();
  for (const source of tables) {
    for (const sourceColumn of columnsByTable.get(source.id) ?? []) {
      const targetName = conventionalReferenceName(sourceColumn.name);
      const target = targetName ? tablesByName.get(normalizeTableName(targetName)) : undefined;
      if (!target || target.id === source.id) {
        continue;
      }
      const targetColumn = (columnsByTable.get(target.id) ?? []).find((column) => column.name.toLowerCase() === "id");
      if (!targetColumn) {
        continue;
      }
      const id = `inferred:${source.id}:${sourceColumn.id}:${target.id}:${targetColumn.id}`;
      edges.set(id, {
        id,
        name: `${source.name}.${sourceColumn.name} -> ${target.name}.${targetColumn.name}`,
        sourceTableId: source.id,
        targetTableId: target.id,
        sourceColumnIds: [sourceColumn.id],
        targetColumnIds: [targetColumn.id],
      });
    }
  }
  return [...edges.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function conventionalReferenceName(columnName: string): string | undefined {
  if (columnName.toLowerCase() === "id") {
    return undefined;
  }
  if (columnName.endsWith("_id")) {
    return columnName.slice(0, -3);
  }
  return columnName.endsWith("Id") ? columnName.slice(0, -2) : undefined;
}

function normalizeTableName(name: string): string {
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return normalized.endsWith("s") ? normalized.slice(0, -1) : normalized;
}
