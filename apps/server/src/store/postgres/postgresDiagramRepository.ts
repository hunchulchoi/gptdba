import type { Pool } from "pg";
import {
  Diagram,
  DiagramDefinition,
  DiagramDefinitionInput,
  DiagramLayout,
  DiagramListQuery,
  DiagramRepository,
  InvalidArgumentError,
  LayoutPatch,
  MAX_LAYOUT_BYTES,
  MAX_LAYOUT_KEYS,
  NotFoundError,
  VersionConflictError,
  assertLayoutPatch,
  normalizeDiagramDefinition,
} from "@gptdba/core";
import { UUID_PATTERN, iso, requireUuid, runQuery, tableQualifier, withTransaction } from "./pgSupport";

interface DiagramRow {
  id: string;
  connection_id: string;
  owner_id: string;
  name: string;
  visibility: DiagramDefinition["visibility"];
  object_keys: string[];
  include_disconnected: boolean;
  expand_depth: 0 | 1 | 2;
  expand_direction: DiagramDefinition["expandDirection"];
  max_nodes: number;
  edge_sources: DiagramDefinition["edgeSources"];
  layout: DiagramLayout;
  version: number;
  created_at: Date;
  updated_at: Date;
}
const COLUMNS =
  "id, connection_id, owner_id, name, visibility, object_keys, include_disconnected, expand_depth, expand_direction, max_nodes, edge_sources, layout, version, created_at, updated_at";

/**
 * DiagramRepository on `diagrams`. The definition is version-locked; the layout is merged with jsonb operators in one
 * UPDATE statement (`positions - removed || set`), so concurrent saves of different nodes both survive and the same
 * node is last-writer-wins, without touching `version`.
 */
export class PostgresDiagramRepository implements DiagramRepository {
  private readonly t: (table: string) => string;

  constructor(
    private readonly pool: Pool,
    options: { schema?: string } = {},
  ) {
    this.t = tableQualifier(options.schema);
  }

  async createDiagram(connectionId: string, ownerId: string, input: DiagramDefinitionInput): Promise<Diagram> {
    requireUuid(connectionId, "Connection");
    requireUuid(ownerId, "User");
    const d = normalizeDiagramDefinition(input);
    const result = await runQuery<DiagramRow>(
      this.pool,
      `insert into ${this.t("diagrams")} (connection_id, owner_id, name, visibility, object_keys, include_disconnected, expand_depth, expand_direction, max_nodes, edge_sources)
       values ($1, $2, $3, $4, $5::text[], $6, $7, $8, $9, $10::text[]) returning ${COLUMNS}`,
      [connectionId, ownerId, d.name, d.visibility, d.objectIds, d.includeDisconnected, d.expandDepth, d.expandDirection, d.maxNodes, d.edgeSources],
    );
    return toDiagram(result.rows[0] as DiagramRow);
  }

  async getDiagram(connectionId: string, diagramId: string, viewerId: string): Promise<Diagram | undefined> {
    requireUuid(connectionId, "Connection");
    if (!UUID_PATTERN.test(diagramId) || !UUID_PATTERN.test(viewerId)) {
      return undefined;
    }
    const result = await runQuery<DiagramRow>(
      this.pool,
      `select ${COLUMNS} from ${this.t("diagrams")} where connection_id = $1 and id = $2 and (owner_id = $3 or visibility = 'shared')`,
      [connectionId, diagramId, viewerId],
    );
    return result.rows[0] && toDiagram(result.rows[0]);
  }

  async listDiagrams(connectionId: string, viewerId: string, query: DiagramListQuery = {}): Promise<Diagram[]> {
    requireUuid(connectionId, "Connection");
    if (!UUID_PATTERN.test(viewerId)) {
      return [];
    }
    const scope = query.scope ?? "all";
    const filter = scope === "own" ? "owner_id = $2" : scope === "shared" ? "visibility = 'shared'" : "(owner_id = $2 or visibility = 'shared')";
    const result = await runQuery<DiagramRow>(
      this.pool,
      `select ${COLUMNS} from ${this.t("diagrams")} where connection_id = $1 and ${filter} and $2::uuid is not null order by updated_at desc, id`,
      [connectionId, viewerId],
    );
    return result.rows.map(toDiagram);
  }

  async updateDiagram(connectionId: string, diagramId: string, actorId: string, patch: Partial<DiagramDefinition>, expectedVersion: number): Promise<Diagram> {
    requireUuid(connectionId, "Connection");
    requireUuid(diagramId, "Diagram");
    requireUuid(actorId, "Diagram");
    return withTransaction(this.pool, async (client) => {
      const locked = await client.query<DiagramRow>(
        `select ${COLUMNS} from ${this.t("diagrams")} where connection_id = $1 and id = $2 and owner_id = $3 for update`,
        [connectionId, diagramId, actorId],
      );
      const current = locked.rows[0];
      if (!current) {
        throw new NotFoundError("Diagram", diagramId);
      }
      if (current.version !== expectedVersion) {
        throw new VersionConflictError(`diagram ${diagramId}`, expectedVersion, current.version);
      }
      const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Partial<DiagramDefinition>;
      const d = normalizeDiagramDefinition({
        name: current.name,
        objectIds: current.object_keys,
        includeDisconnected: current.include_disconnected,
        expandDepth: current.expand_depth,
        expandDirection: current.expand_direction,
        maxNodes: current.max_nodes,
        edgeSources: current.edge_sources,
        visibility: current.visibility,
        ...defined,
      });
      const updated = await client.query<DiagramRow>(
        `update ${this.t("diagrams")}
            set name = $3, visibility = $4, object_keys = $5::text[], include_disconnected = $6, expand_depth = $7, expand_direction = $8,
                max_nodes = $9, edge_sources = $10::text[], version = version + 1, updated_at = now()
          where connection_id = $1 and id = $2 returning ${COLUMNS}`,
        [connectionId, diagramId, d.name, d.visibility, d.objectIds, d.includeDisconnected, d.expandDepth, d.expandDirection, d.maxNodes, d.edgeSources],
      );
      return toDiagram(updated.rows[0] as DiagramRow);
    });
  }

  async patchLayout(connectionId: string, diagramId: string, actorId: string, patch: LayoutPatch): Promise<Diagram> {
    requireUuid(connectionId, "Connection");
    requireUuid(diagramId, "Diagram");
    requireUuid(actorId, "Diagram");
    assertLayoutPatch(patch);
    const positions = split(patch.positions);
    const expanded = split(patch.expanded);
    const hasViewport = patch.viewport !== undefined;
    // One statement: lock the row (FOR UPDATE re-reads the latest committed layout), merge, and write only if the
    // MERGED result is within the caps. No row written = missing/not owner (checked next) or over the limit.
    const result = await runQuery<DiagramRow>(
      this.pool,
      `with cur as (
         select id, jsonb_set(jsonb_set(jsonb_set(layout,
                  '{positions}', (coalesce(layout->'positions', '{}'::jsonb) - $4::text[]) || $5::jsonb),
                  '{expanded}',  (coalesce(layout->'expanded',  '{}'::jsonb) - $6::text[]) || $7::jsonb),
                  '{viewport}',  case when $8::boolean then $9::jsonb else coalesce(layout->'viewport', 'null'::jsonb) end) as merged
           from ${this.t("diagrams")}
          where connection_id = $1 and id = $2 and owner_id = $3
            for update)
       update ${this.t("diagrams")} d
          set layout = cur.merged, updated_at = now()
         from cur
        where d.id = cur.id
          and octet_length(cur.merged::text) <= $10
          and (select count(*) from jsonb_object_keys(cur.merged->'positions')) <= $11
          and (select count(*) from jsonb_object_keys(cur.merged->'expanded')) <= $11
        returning ${COLUMNS.split(", ").map((c) => `d.${c}`).join(", ")}`,
      [connectionId, diagramId, actorId, positions.remove, JSON.stringify(positions.set), expanded.remove, JSON.stringify(expanded.set), hasViewport, JSON.stringify(patch.viewport ?? null), MAX_LAYOUT_BYTES, MAX_LAYOUT_KEYS],
    );
    if (!result.rows[0]) {
      const exists = await runQuery(this.pool, `select 1 from ${this.t("diagrams")} where connection_id = $1 and id = $2 and owner_id = $3`, [connectionId, diagramId, actorId]);
      if (exists.rowCount === 0) {
        throw new NotFoundError("Diagram", diagramId);
      }
      throw new InvalidArgumentError("The layout would exceed its size limits");
    }
    return toDiagram(result.rows[0]);
  }

  async deleteDiagram(connectionId: string, diagramId: string, actorId: string): Promise<void> {
    requireUuid(connectionId, "Connection");
    requireUuid(diagramId, "Diagram");
    requireUuid(actorId, "Diagram");
    const result = await runQuery(this.pool, `delete from ${this.t("diagrams")} where connection_id = $1 and id = $2 and owner_id = $3`, [connectionId, diagramId, actorId]);
    if (result.rowCount === 0) {
      throw new NotFoundError("Diagram", diagramId);
    }
  }
}

function split<T>(delta: Record<string, T | null> | undefined): { set: Record<string, T>; remove: string[] } {
  const set: Record<string, T> = {};
  const remove: string[] = [];
  for (const [key, value] of Object.entries(delta ?? {})) {
    if (value === null) {
      remove.push(key);
    } else {
      set[key] = value;
    }
  }
  return { set, remove };
}

function toDiagram(row: DiagramRow): Diagram {
  return {
    id: row.id,
    connectionId: row.connection_id,
    ownerId: row.owner_id,
    name: row.name,
    visibility: row.visibility,
    objectIds: row.object_keys,
    includeDisconnected: row.include_disconnected,
    expandDepth: row.expand_depth,
    expandDirection: row.expand_direction,
    maxNodes: row.max_nodes,
    edgeSources: row.edge_sources,
    layout: { positions: row.layout.positions ?? {}, viewport: row.layout.viewport ?? null, expanded: row.layout.expanded ?? {} },
    version: row.version,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}
