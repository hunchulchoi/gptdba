import { SchemaObjectMetadata } from "../domain/types";
import { IndexExclusionRules } from "../profiles/databaseProfiles";

export interface DatabaseIndexExclusionTableOption {
  tableId: string;
  label: string;
  description: string;
  selected: boolean;
}

export interface DatabaseIndexExclusionsPresentationModel {
  title: string;
  isMissingTables: boolean;
  tableOptions: DatabaseIndexExclusionTableOption[];
  patternText: string;
}

export function createDatabaseIndexExclusionsPresentationModel(
  tables: SchemaObjectMetadata[],
  current: IndexExclusionRules,
): DatabaseIndexExclusionsPresentationModel {
  return {
    title: "Configure Index Exclusions",
    isMissingTables: tables.length === 0,
    tableOptions: tables.map((table) => ({
      tableId: table.id,
      label: table.name,
      description: table.id,
      selected: current.tableIds.includes(table.id),
    })),
    patternText: current.patterns.join(", "),
  };
}
