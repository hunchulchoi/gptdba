import type { EvidenceStatus, SourceEvidenceDto } from "../api/contracts";

/** What the store keeps per (connection, object): the redacted evidence and the facts that decide whether it is stale. */
export interface StoredSourceEvidence {
  connectionId: string;
  objectId: string;
  /** The collection the extraction was made against. */
  collectionId: string;
  status: EvidenceStatus;
  sourceHash: string | null;
  extractorVersion: number;
  /** Never contains the raw source text. */
  evidence: SourceEvidenceDto;
  extractedAt: string;
  /** Null for a worker run, or when the user was deleted. */
  extractedBy: string | null;
}

export type SourceEvidenceInput = Omit<StoredSourceEvidence, "extractedAt" | "status" | "sourceHash" | "extractorVersion"> & { extractedAt?: string };

/**
 * Stored source evidence (GPTWEB-32 §3). Keyed by (connection, object id); extracting again overwrites. Rights and
 * the check that the object exists are the service's business. Deleting a connection deletes its evidence.
 */
export interface SourceEvidenceRepository {
  get(connectionId: string, objectId: string): Promise<StoredSourceEvidence | undefined>;
  /** Inserts or replaces. `status`, `sourceHash` and `extractorVersion` are taken from `evidence`. */
  put(input: SourceEvidenceInput): Promise<StoredSourceEvidence>;
  /**
   * Deletes the connection's evidence whose object id is not in `keepObjectIds`; returns how many rows went.
   * `extractedBefore` (ISO time) limits the delete to rows extracted at or before it, so a row written while the caller was
   * reading the ids it keeps (e.g. for an object of a newer collection) survives.
   */
  deleteMissing(connectionId: string, keepObjectIds: readonly string[], options?: { extractedBefore?: string }): Promise<number>;
}
