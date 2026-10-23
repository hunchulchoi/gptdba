import type { Pool } from "pg";
import { EnvComparison, EnvComparisonRepository, NotFoundError, SchemaMappingDto, VersionConflictError, normalizeEnvComparisonInput } from "@gptdba/core";
import { UUID_PATTERN, iso, requireUuid, runQuery, tableQualifier, withTransaction } from "./pgSupport";

interface Row {
  id: string;
  name: string;
  base_connection_id: string;
  target_connection_id: string;
  schema_map: SchemaMappingDto[];
  options: { includeComments?: boolean; includeColumnOrder?: boolean };
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  version: number;
}
const COLUMNS = "id, name, base_connection_id, target_connection_id, schema_map, options, created_by, created_at, updated_at, version";

/** EnvComparisonRepository on `env_comparisons` (migration 0006). The definition is version-locked with `select ... for update`. */
export class PostgresEnvComparisonRepository implements EnvComparisonRepository {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async create(input: Parameters<EnvComparisonRepository["create"]>[0], createdBy: string | null): Promise<EnvComparison> {
    const d = normalizeEnvComparisonInput(input);
    requireUuid(d.baseConnectionId, "Connection");
    requireUuid(d.targetConnectionId, "Connection");
    if (createdBy !== null) {
      requireUuid(createdBy, "User");
    }
    const result = await runQuery<Row>(
      this.pool,
      `insert into ${this.t("env_comparisons")} (name, base_connection_id, target_connection_id, schema_map, options, created_by)
       values ($1, $2, $3, $4::jsonb, $5::jsonb, $6) returning ${COLUMNS}`,
      [d.name, d.baseConnectionId, d.targetConnectionId, JSON.stringify(d.schemaMap), JSON.stringify(d.options), createdBy],
    );
    return toComparison(result.rows[0] as Row);
  }

  async get(id: string): Promise<EnvComparison | undefined> {
    if (!UUID_PATTERN.test(id)) {
      return undefined;
    }
    const result = await runQuery<Row>(this.pool, `select ${COLUMNS} from ${this.t("env_comparisons")} where id = $1`, [id]);
    return result.rows[0] && toComparison(result.rows[0]);
  }

  async list(): Promise<EnvComparison[]> {
    const result = await runQuery<Row>(this.pool, `select ${COLUMNS} from ${this.t("env_comparisons")} order by updated_at desc, id`, []);
    return result.rows.map(toComparison);
  }

  async update(id: string, input: Parameters<EnvComparisonRepository["update"]>[1], expectedVersion: number): Promise<EnvComparison> {
    requireUuid(id, "Comparison");
    const d = normalizeEnvComparisonInput(input);
    requireUuid(d.baseConnectionId, "Connection");
    requireUuid(d.targetConnectionId, "Connection");
    return withTransaction(this.pool, async (client) => {
      const locked = await client.query<Row>(`select version from ${this.t("env_comparisons")} where id = $1 for update`, [id]);
      const current = locked.rows[0];
      if (!current) {
        throw new NotFoundError("Comparison", id);
      }
      if (current.version !== expectedVersion) {
        throw new VersionConflictError(`comparison ${id}`, expectedVersion, current.version);
      }
      const updated = await client.query<Row>(
        `update ${this.t("env_comparisons")}
            set name = $2, base_connection_id = $3, target_connection_id = $4, schema_map = $5::jsonb, options = $6::jsonb,
                version = version + 1, updated_at = greatest(now(), updated_at + interval '1 microsecond')
          where id = $1 returning ${COLUMNS}`,
        [id, d.name, d.baseConnectionId, d.targetConnectionId, JSON.stringify(d.schemaMap), JSON.stringify(d.options)],
      );
      return toComparison(updated.rows[0] as Row);
    });
  }

  async delete(id: string): Promise<void> {
    requireUuid(id, "Comparison");
    const result = await runQuery(this.pool, `delete from ${this.t("env_comparisons")} where id = $1`, [id]);
    if (result.rowCount === 0) {
      throw new NotFoundError("Comparison", id);
    }
  }
}

function toComparison(row: Row): EnvComparison {
  return {
    id: row.id,
    name: row.name,
    baseConnectionId: row.base_connection_id,
    targetConnectionId: row.target_connection_id,
    schemaMap: row.schema_map.map((entry) => ({ base: entry.base, target: entry.target })),
    options: { includeComments: row.options.includeComments === true, includeColumnOrder: row.options.includeColumnOrder === true },
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    version: row.version,
  };
}
