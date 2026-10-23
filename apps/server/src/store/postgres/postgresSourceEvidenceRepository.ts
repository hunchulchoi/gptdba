import type { Pool } from "pg";
import type { SourceEvidenceDto, SourceEvidenceInput, SourceEvidenceRepository, StoredSourceEvidence } from "@gptdba/core";
import { iso, requireUuid, runQuery, tableQualifier } from "./pgSupport";

interface Row {
  connection_id: string;
  object_id: string;
  collection_id: string;
  status: StoredSourceEvidence["status"];
  source_hash: string | null;
  extractor_version: number;
  evidence: SourceEvidenceDto;
  extracted_at: Date;
  extracted_by: string | null;
}
const COLUMNS = "connection_id, object_id, collection_id, status, source_hash, extractor_version, evidence, extracted_at, extracted_by";

/** SourceEvidenceRepository on `source_evidence` (migration 0010). */
export class PostgresSourceEvidenceRepository implements SourceEvidenceRepository {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async get(connectionId: string, objectId: string): Promise<StoredSourceEvidence | undefined> {
    requireUuid(connectionId, "Connection");
    const result = await runQuery<Row>(this.pool, `select ${COLUMNS} from ${this.t("source_evidence")} where connection_id = $1 and object_id = $2`, [connectionId, objectId]);
    const row = result.rows[0];
    return row === undefined ? undefined : toStored(row);
  }

  async put(input: SourceEvidenceInput): Promise<StoredSourceEvidence> {
    requireUuid(input.connectionId, "Connection");
    requireUuid(input.collectionId, "Collection");
    if (input.extractedBy !== null) {
      requireUuid(input.extractedBy, "User");
    }
    const evidence = input.evidence;
    const result = await runQuery<Row>(
      this.pool,
      `insert into ${this.t("source_evidence")} (connection_id, object_id, collection_id, status, source_hash, extractor_version, evidence, extracted_at, extracted_by)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, coalesce($8::timestamptz, now()), $9)
       on conflict (connection_id, object_id) do update set
         collection_id = excluded.collection_id, status = excluded.status, source_hash = excluded.source_hash,
         extractor_version = excluded.extractor_version, evidence = excluded.evidence, extracted_at = excluded.extracted_at, extracted_by = excluded.extracted_by
       returning ${COLUMNS}`,
      [input.connectionId, input.objectId, input.collectionId, evidence.status, evidence.sourceHash ?? null, evidence.extractorVersion, JSON.stringify(evidence), input.extractedAt ?? null, input.extractedBy],
    );
    return toStored(result.rows[0] as Row);
  }

  async deleteMissing(connectionId: string, keepObjectIds: readonly string[], options: { extractedBefore?: string } = {}): Promise<number> {
    requireUuid(connectionId, "Connection");
    const result = await runQuery(
      this.pool,
      `delete from ${this.t("source_evidence")} where connection_id = $1 and object_id <> all($2::text[]) and ($3::timestamptz is null or extracted_at <= $3::timestamptz)`,
      [connectionId, [...keepObjectIds], options.extractedBefore ?? null],
    );
    return result.rowCount;
  }
}

const toStored = (row: Row): StoredSourceEvidence => ({
  connectionId: row.connection_id,
  objectId: row.object_id,
  collectionId: row.collection_id,
  status: row.status,
  sourceHash: row.source_hash,
  extractorVersion: row.extractor_version,
  evidence: row.evidence,
  extractedAt: iso(row.extracted_at),
  extractedBy: row.extracted_by,
});
