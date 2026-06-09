import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SemanticOverlay, SemanticRelation, SemanticRelationInput } from "../domain/semanticOverlay";

interface StoredSemanticOverlays {
  overlays: SemanticOverlay[];
}

export class JsonSemanticOverlayStore {
  private readonly filePath: string;

  constructor(private readonly directory: string) {
    this.filePath = join(directory, "semantic-overlays.json");
  }

  async getOverlay(profileId: string): Promise<SemanticOverlay> {
    const state = await this.loadState();
    return state.overlays.find((overlay) => overlay.profileId === profileId) ?? emptyOverlay(profileId);
  }

  async saveTableNote(profileId: string, tableId: string, note: string): Promise<SemanticOverlay> {
    const state = await this.loadState();
    const overlay = getOrCreateOverlay(state, profileId);
    const updatedAt = new Date().toISOString();
    const existing = overlay.tableNotes.find((candidate) => candidate.tableId === tableId);

    if (existing) {
      existing.note = note;
      existing.updatedAt = updatedAt;
    } else {
      overlay.tableNotes.push({ tableId, note, updatedAt });
    }

    await this.saveState(state);
    return overlay;
  }

  async addSemanticRelation(profileId: string, input: SemanticRelationInput): Promise<SemanticOverlay> {
    const state = await this.loadState();
    const overlay = getOrCreateOverlay(state, profileId);
    const createdAt = new Date().toISOString();
    const relation: SemanticRelation = {
      id: randomUUID(),
      sourceTableId: input.sourceTableId,
      sourceColumnId: input.sourceColumnId,
      targetTableId: input.targetTableId,
      targetColumnId: input.targetColumnId,
      label: input.label,
      note: input.note,
      createdAt,
    };

    overlay.semanticRelations.push(relation);
    await this.saveState(state);
    return overlay;
  }

  private async loadState(): Promise<StoredSemanticOverlays> {
    try {
      return JSON.parse(await readFile(this.filePath, "utf8")) as StoredSemanticOverlays;
    } catch (error) {
      if (isMissingFileError(error)) {
        return { overlays: [] };
      }

      throw error;
    }
  }

  private async saveState(state: StoredSemanticOverlays): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    await writeFile(this.filePath, JSON.stringify(state, null, 2), "utf8");
  }
}

function getOrCreateOverlay(state: StoredSemanticOverlays, profileId: string): SemanticOverlay {
  let overlay = state.overlays.find((candidate) => candidate.profileId === profileId);
  if (!overlay) {
    overlay = emptyOverlay(profileId);
    state.overlays.push(overlay);
  }

  return overlay;
}

function emptyOverlay(profileId: string): SemanticOverlay {
  return {
    profileId,
    tableNotes: [],
    columnNotes: [],
    semanticRelations: [],
  };
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
