export interface SemanticOverlay {
  profileId: string;
  tableNotes: TableNote[];
  columnNotes: ColumnNote[];
  semanticRelations: SemanticRelation[];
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
