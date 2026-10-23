import type { SourceEvidenceInput, SourceEvidenceRepository, StoredSourceEvidence } from "../ports/sourceEvidenceRepository";

/** Reference implementation of SourceEvidenceRepository (tests, local development). */
export class InMemorySourceEvidenceRepository implements SourceEvidenceRepository {
  private readonly rows = new Map<string, StoredSourceEvidence>();

  private key(connectionId: string, objectId: string): string {
    return JSON.stringify([connectionId, objectId]);
  }

  async get(connectionId: string, objectId: string): Promise<StoredSourceEvidence | undefined> {
    const row = this.rows.get(this.key(connectionId, objectId));
    return row === undefined ? undefined : structuredClone(row);
  }

  async put(input: SourceEvidenceInput): Promise<StoredSourceEvidence> {
    const row: StoredSourceEvidence = {
      connectionId: input.connectionId,
      objectId: input.objectId,
      collectionId: input.collectionId,
      status: input.evidence.status,
      sourceHash: input.evidence.sourceHash ?? null,
      extractorVersion: input.evidence.extractorVersion,
      evidence: structuredClone(input.evidence),
      extractedAt: input.extractedAt ?? new Date().toISOString(),
      extractedBy: input.extractedBy,
    };
    this.rows.set(this.key(input.connectionId, input.objectId), row);
    return structuredClone(row);
  }

  async deleteMissing(connectionId: string, keepObjectIds: readonly string[], options: { extractedBefore?: string } = {}): Promise<number> {
    const keep = new Set(keepObjectIds);
    const cutoff = options.extractedBefore === undefined ? undefined : Date.parse(options.extractedBefore);
    let removed = 0;
    for (const [key, row] of [...this.rows]) {
      if (row.connectionId === connectionId && !keep.has(row.objectId) && (cutoff === undefined || Date.parse(row.extractedAt) <= cutoff)) {
        this.rows.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}
