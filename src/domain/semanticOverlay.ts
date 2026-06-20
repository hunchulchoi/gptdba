import { SchemaObjectKind } from "./types";

export interface SemanticOverlay {
  profileId: string;
  tableNotes: TableNote[];
  columnNotes: ColumnNote[];
  semanticRelations: SemanticRelation[];
  tableMetadata: TableMetadataOverlay[];
  columnMetadata: ColumnMetadataOverlay[];
  virtualForeignKeys: VirtualForeignKey[];
}

export interface TableNote {
  tableId: string;
  note: string;
  updatedAt: string;
}

export interface ColumnNote {
  columnId: string;
  note: string;
  updatedAt: string;
}

export type TableUsageStatus = "active" | "inactive" | "temporary";

export interface TableMetadataInput {
  usageStatus?: TableUsageStatus;
  comment?: string;
  note?: string;
  tags?: string[];
  favorite?: boolean;
  columns?: SchemaObjectColumnReference[];
}

export interface ColumnMetadataInput {
  comment?: string;
  note?: string;
  personalInfo?: boolean;
  encrypted?: boolean;
}

export interface TableMetadataOverlay extends TableMetadataInput {
  tableId: string;
  objectId?: string;
  objectKind?: SchemaObjectKind;
  updatedAt: string;
}

export interface ColumnMetadataOverlay extends ColumnMetadataInput {
  columnId: string;
  updatedAt: string;
}

export interface SchemaObjectColumnReference {
  tableId?: string;
  columnId: string;
  tableName?: string;
  columnName?: string;
  note?: string;
}

export interface SemanticRelation {
  id: string;
  sourceTableId: string;
  sourceColumnId?: string;
  targetTableId: string;
  targetColumnId?: string;
  label: string;
  note?: string;
  createdAt: string;
}

export interface SemanticRelationInput {
  sourceTableId: string;
  sourceColumnId?: string;
  targetTableId: string;
  targetColumnId?: string;
  label: string;
  note?: string;
}

export interface VirtualForeignKey extends SemanticRelation {}
