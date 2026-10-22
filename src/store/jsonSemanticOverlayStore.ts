import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ColumnMetadataInput,
  ColumnMetadataOverlay,
  inferUsageStatusSource,
  SemanticOverlay,
  SemanticRelation,
  SemanticRelationInput,
  TableMetadataInput,
  TableMetadataOverlay,
  VirtualForeignKey,
} from "../domain/semanticOverlay";
import { SchemaObjectKind } from "../domain/types";

interface StoredSemanticOverlays {
  overlays: SemanticOverlay[];
}

type JsonlOverlayRecord =
  | ({ kind: "object"; profileId: string; objectId: string; objectKind: SchemaObjectKind } & TableMetadataInput & { updatedAt: string })
  | ({ kind: "table"; profileId: string; category?: string } & TableMetadataOverlay)
  | ({ kind: "column"; profileId: string } & ColumnMetadataOverlay)
  | ({ kind: "virtualForeignKey"; profileId: string } & VirtualForeignKey);

export class JsonSemanticOverlayStore {
  private readonly filePath: string;
  private readonly legacyFilePath: string;
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(private readonly directory: string) {
    this.filePath = join(directory, "table-metadata-overlays.jsonl");
    this.legacyFilePath = join(directory, "semantic-overlays.json");
  }

  async getOverlay(profileId: string): Promise<SemanticOverlay> {
    return recordsToOverlay(profileId, await this.loadRecords());
  }

  async saveTableNote(profileId: string, tableId: string, note: string): Promise<SemanticOverlay> {
    return this.saveTableMetadata(profileId, tableId, { note });
  }

  async saveSchemaObjectMetadata(
    profileId: string,
    objectId: string,
    objectKind: SchemaObjectKind,
    input: TableMetadataInput,
  ): Promise<SemanticOverlay> {
    return this.saveObjectMetadata(profileId, objectId, objectKind, input);
  }

  async saveTableMetadata(
    profileId: string,
    tableId: string,
    input: TableMetadataInput,
  ): Promise<SemanticOverlay> {
    return this.saveObjectMetadata(profileId, tableId, "table", input);
  }

  async saveObjectMetadata(
    profileId: string,
    objectId: string,
    objectKind: SchemaObjectKind,
    input: TableMetadataInput,
  ): Promise<SemanticOverlay> {
    return this.mutateRecords(async (records) => {
      const updatedAt = new Date().toISOString();
      const index = records.findIndex(
        (record) =>
          record.profileId === profileId &&
          ((record.kind === "object" && record.objectId === objectId) || (record.kind === "table" && record.tableId === objectId)),
      );
      const existing = index >= 0 && (records[index].kind === "object" || records[index].kind === "table") ? records[index] : undefined;
      const next: JsonlOverlayRecord = {
        kind: "object",
        profileId,
        objectId,
        objectKind,
        usageStatus: input.usageStatus ?? existing?.usageStatus,
        // Legacy records have no source; pin the inferred one before other fields (e.g. note) change.
        usageStatusSource:
          input.usageStatusSource ??
          existing?.usageStatusSource ??
          (existing?.usageStatus ? inferUsageStatusSource(existing) : undefined),
        comment: input.comment ?? existing?.comment,
        note: input.note ?? existing?.note,
        tags: input.tags ?? existing?.tags,
        favorite: input.favorite ?? existing?.favorite,
        columns: input.columns ?? existing?.columns,
        updatedAt,
      };

      if (index >= 0) {
        records[index] = next;
      } else {
        records.push(next);
      }

      return recordsToOverlay(profileId, records);
    });
  }

  async saveColumnMetadata(
    profileId: string,
    columnId: string,
    input: ColumnMetadataInput,
  ): Promise<SemanticOverlay> {
    return this.mutateRecords(async (records) => {
      const updatedAt = new Date().toISOString();
      const index = records.findIndex(
        (record) => record.kind === "column" && record.profileId === profileId && record.columnId === columnId,
      );
      const existing = index >= 0 && records[index].kind === "column" ? records[index] : undefined;
      const next: JsonlOverlayRecord = {
        kind: "column",
        profileId,
        columnId,
        comment: input.comment ?? existing?.comment,
        note: input.note ?? existing?.note,
        personalInfo: input.personalInfo ?? existing?.personalInfo,
        encrypted: input.encrypted ?? existing?.encrypted,
        updatedAt,
      };

      if (index >= 0) {
        records[index] = next;
      } else {
        records.push(next);
      }

      return recordsToOverlay(profileId, records);
    });
  }

  async addSemanticRelation(profileId: string, input: SemanticRelationInput): Promise<SemanticOverlay> {
    return this.mutateRecords(async (records) => {
      const createdAt = new Date().toISOString();
      const relation: JsonlOverlayRecord = {
        kind: "virtualForeignKey",
        profileId,
        id: randomUUID(),
        sourceTableId: input.sourceTableId,
        sourceColumnId: input.sourceColumnId,
        targetTableId: input.targetTableId,
        targetColumnId: input.targetColumnId,
        label: input.label,
        note: input.note,
        createdAt,
      };

      records.push(relation);
      return recordsToOverlay(profileId, records);
    });
  }

  async getJsonlPath(): Promise<string> {
    await mkdir(this.directory, { recursive: true });
    try {
      await readFile(this.filePath, "utf8");
    } catch (error) {
      if (isMissingFileError(error)) {
        await writeFile(this.filePath, "", "utf8");
      } else {
        throw error;
      }
    }
    return this.filePath;
  }

  private async loadRecords(): Promise<JsonlOverlayRecord[]> {
    try {
      const content = await readFile(this.filePath, "utf8");
      return content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line, index) => parseJsonlOverlayRecord(this.filePath, index + 1, line));
    } catch (error) {
      if (isMissingFileError(error)) {
        return this.loadLegacyRecords();
      }

      throw error;
    }
  }

  private async saveRecords(records: JsonlOverlayRecord[]): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    await writeFile(this.filePath, records.map((record) => JSON.stringify(record)).join("\n") + "\n", "utf8");
  }

  private mutateRecords<T>(mutator: (records: JsonlOverlayRecord[]) => Promise<T> | T): Promise<T> {
    const operation = this.mutationQueue.then(async () => {
      const records = await this.loadRecords();
      const result = await mutator(records);
      await this.saveRecords(records);
      return result;
    });
    this.mutationQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async loadLegacyRecords(): Promise<JsonlOverlayRecord[]> {
    try {
      const state = JSON.parse(await readFile(this.legacyFilePath, "utf8")) as StoredSemanticOverlays;
      return state.overlays.flatMap(legacyOverlayToRecords);
    } catch (error) {
      if (isMissingFileError(error)) {
        return [];
      }

      throw error;
    }
  }
}

function parseJsonlOverlayRecord(filePath: string, lineNumber: number, line: string): JsonlOverlayRecord {
  try {
    return JSON.parse(line) as JsonlOverlayRecord;
  } catch (error) {
    const reason = error instanceof Error ? error.message : "Invalid JSON";
    throw new Error(`${filePath}:${lineNumber} contains invalid JSONL. Each line must be one JSON object. ${reason}`);
  }
}

function emptyOverlay(profileId: string): SemanticOverlay {
  return {
    profileId,
    tableNotes: [],
    columnNotes: [],
    semanticRelations: [],
    tableMetadata: [],
    columnMetadata: [],
    virtualForeignKeys: [],
  };
}

function recordsToOverlay(profileId: string, records: JsonlOverlayRecord[]): SemanticOverlay {
  const overlay = emptyOverlay(profileId);
  for (const record of records) {
    if (record.profileId !== profileId) {
      continue;
    }

    if (record.kind === "object" || record.kind === "table") {
      const objectId = record.kind === "object" ? record.objectId : record.tableId;
      const objectKind = record.kind === "object" ? record.objectKind : inferSchemaObjectKind(objectId);
      const metadata = {
        tableId: objectId,
        objectId,
        objectKind,
        usageStatus: record.usageStatus,
        usageStatusSource: record.usageStatusSource,
        comment: record.comment,
        note: record.note,
        tags: record.tags,
        favorite: record.favorite,
        columns: record.columns,
        updatedAt: record.updatedAt,
      };
      overlay.tableMetadata.push(metadata);
      if (record.note) {
        overlay.tableNotes.push({ tableId: objectId, note: record.note, updatedAt: record.updatedAt });
      }
      continue;
    }

    if (record.kind === "column") {
      const metadata = {
        columnId: record.columnId,
        comment: record.comment,
        note: record.note,
        personalInfo: record.personalInfo,
        encrypted: record.encrypted,
        updatedAt: record.updatedAt,
      };
      overlay.columnMetadata.push(metadata);
      if (record.note) {
        overlay.columnNotes.push({ columnId: record.columnId, note: record.note, updatedAt: record.updatedAt });
      }
      continue;
    }

    const relation: SemanticRelation = {
      id: record.id,
      sourceTableId: record.sourceTableId,
      sourceColumnId: record.sourceColumnId,
      targetTableId: record.targetTableId,
      targetColumnId: record.targetColumnId,
      label: record.label,
      note: record.note,
      createdAt: record.createdAt,
    };
    overlay.virtualForeignKeys.push(relation);
    overlay.semanticRelations.push(relation);
  }

  return overlay;
}

function inferSchemaObjectKind(objectId: string): SchemaObjectKind {
  const prefix = objectId.split(":", 1)[0];
  if (
    prefix === "table" ||
    prefix === "view" ||
    prefix === "procedure" ||
    prefix === "function" ||
    prefix === "package" ||
    prefix === "trigger" ||
    prefix === "sequence"
  ) {
    return prefix;
  }

  return "table";
}

function legacyOverlayToRecords(overlay: SemanticOverlay): JsonlOverlayRecord[] {
  return [
    ...(overlay.tableNotes ?? []).map<JsonlOverlayRecord>((note) => ({
      kind: "table",
      profileId: overlay.profileId,
      tableId: note.tableId,
      note: note.note,
      updatedAt: note.updatedAt,
    })),
    ...(overlay.columnNotes ?? []).map<JsonlOverlayRecord>((note) => ({
      kind: "column",
      profileId: overlay.profileId,
      columnId: note.columnId,
      note: note.note,
      updatedAt: note.updatedAt,
    })),
    ...(overlay.semanticRelations ?? []).map<JsonlOverlayRecord>((relation) => ({
      kind: "virtualForeignKey",
      profileId: overlay.profileId,
      ...relation,
    })),
  ];
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
