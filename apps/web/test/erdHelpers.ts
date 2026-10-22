import type { DiagramDto, GraphEdgeDto, GraphNodeDto, GraphQueryDto, GraphResponseDto } from "@gptdba/core";
import { CID, COL, makeFetch, obj, scenario, type FakeFetch, type Handler, type Scenario } from "./helpers";

export const base = `/api/v1/connections/${CID}`;
export const O = {
  orders: "table:public.orders",
  customers: "table:public.customers",
  items: "table:public.items",
  lonely: "table:public.lonely",
  gone: "table:public.gone",
};

const cols = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c${i}`, name: i === 0 ? "id" : `col${i}`, dataType: "int", nullable: i > 0, isPrimaryKey: i === 0, isForeignKey: i === 1 }));
const NODES: Record<string, Omit<GraphNodeDto, "seed">> = {
  [O.orders]: { id: O.orders, kind: "table", schemaId: "s-public", schemaName: "public", name: "orders", columns: cols(3) },
  [O.customers]: { id: O.customers, kind: "table", schemaId: "s-public", schemaName: "public", name: "customers", columns: cols(2) },
  [O.items]: { id: O.items, kind: "table", schemaId: "s-public", schemaName: "public", name: "items", columns: cols(12) },
  [O.lonely]: { id: O.lonely, kind: "table", schemaId: "s-public", schemaName: "public", name: "lonely", columns: cols(1) },
};
const EDGES: GraphEdgeDto[] = [
  { id: "fk1", kind: "fk", source: O.orders, target: O.customers, sourceColumns: ["customer_id"], targetColumns: ["id"] },
  { id: "vfk1", kind: "virtual_fk", source: O.items, target: O.orders, sourceColumns: ["order_id"], targetColumns: ["id"] },
  { id: "sem1", kind: "semantic", source: O.items, target: O.customers, sourceColumns: [], targetColumns: [] },
];

/** A tiny graph engine standing in for the server (BFS over EDGES, seeds first, edges only between drawn nodes). */
export function computeGraph(q: GraphQueryDto, cid = CID, over: Partial<GraphResponseDto> = {}): GraphResponseDto {
  const seeds = q.objectIds.filter((id) => NODES[id]);
  const missing = q.objectIds.filter((id) => !NODES[id]);
  const drawn = new Set(seeds);
  let frontier = [...seeds];
  for (let d = 0; d < q.expandDepth; d++) {
    const next: string[] = [];
    for (const e of EDGES) {
      for (const [from, to, dir] of [[e.source, e.target, "out"], [e.target, e.source, "in"]] as const) {
        if (frontier.includes(from) && !drawn.has(to) && (q.expandDirection === "both" || q.expandDirection === dir)) {
          drawn.add(to);
          next.push(to);
        }
      }
    }
    frontier = next;
  }
  const edges = EDGES.filter((e) => drawn.has(e.source) && drawn.has(e.target));
  const nodes = [...drawn]
    .map((id) => ({ ...NODES[id], seed: seeds.includes(id) }))
    .filter((n) => q.includeDisconnected || n.seed || edges.some((e) => e.source === n.id || e.target === n.id));
  return { connectionId: cid, collectionId: COL, nodes, edges, missingObjectIds: missing, truncated: false, ...over };
}

export function diagram(id: string, over: Partial<DiagramDto> = {}): DiagramDto {
  return {
    id,
    connectionId: CID,
    ownerId: "u1",
    ownerName: "김철수",
    isOwner: true,
    name: `다이어그램 ${id}`,
    objectIds: [O.orders],
    includeDisconnected: true,
    expandDepth: 1,
    expandDirection: "both",
    maxNodes: 80,
    edgeSources: ["explicit", "semantic"],
    visibility: "private",
    layout: { positions: {}, viewport: null, expanded: {} },
    version: 1,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...over,
  };
}

export interface ErdFake {
  fake: FakeFetch;
  diagrams: Map<string, DiagramDto>;
  /** Overrides merged into every computed graph of a diagram. */
  graphOverrides: Map<string, Partial<GraphResponseDto>>;
  calls: (method: string, pathPart: string) => { method: string; path: string; body: unknown }[];
}

export function erdFake(initial: DiagramDto[] = [], s: Scenario = {}, extra: Record<string, Handler> = {}): ErdFake {
  const objects = [
    obj("orders", "table"),
    obj("customers", "table"),
    obj("items", "table"),
    obj("lonely", "table"),
    obj("seq1", "sequence"),
  ];
  const fake = makeFetch({ ...scenario({ objects, ...s }) });
  const diagrams = new Map(initial.map((d) => [d.id, d]));
  const graphOverrides = new Map<string, Partial<GraphResponseDto>>();
  const query = (d: DiagramDto): GraphQueryDto => ({ objectIds: d.objectIds, expandDepth: d.expandDepth, expandDirection: d.expandDirection, maxNodes: d.maxNodes, includeDisconnected: d.includeDisconnected, edgeSources: d.edgeSources });

  const wire = (id: string) => {
    const p = `${base}/diagrams/${id}`;
    fake.routes[`GET ${p}`] = () => (diagrams.has(id) ? [200, diagrams.get(id)] : [404, { code: "NOT_FOUND", message: "nf" }]);
    fake.routes[`GET ${p}/graph`] = () => {
      const d = diagrams.get(id);
      return d ? [200, computeGraph(query(d), CID, graphOverrides.get(id))] : [404, { code: "NOT_FOUND", message: "nf" }];
    };
    fake.routes[`PUT ${p}`] = ({ body }) => {
      const d = diagrams.get(id) as DiagramDto;
      const b = body as { patch: Partial<DiagramDto>; expectedVersion: number };
      if (b.expectedVersion !== d.version) {
        return [409, { code: "VERSION_CONFLICT", message: "conflict" }];
      }
      const next = { ...d, ...b.patch, version: d.version + 1 };
      diagrams.set(id, next);
      return [200, next];
    };
    fake.routes[`PATCH ${p}/layout`] = () => [200, diagrams.get(id)?.layout];
    fake.routes[`DELETE ${p}`] = () => {
      diagrams.delete(id);
      return [204, null];
    };
  };
  let seq = 0;
  for (const id of diagrams.keys()) {
    wire(id);
  }
  fake.routes[`GET ${base}/diagrams`] = ({ url }) => {
    const scope = url.searchParams.get("scope") ?? "own";
    const list = [...diagrams.values()].filter((d) => (scope === "all" ? true : scope === "own" ? d.isOwner : !d.isOwner));
    return [200, { diagrams: list.map(({ layout: _layout, ...rest }) => rest) }];
  };
  fake.routes[`POST ${base}/diagrams`] = ({ body }) => {
    const id = `new${++seq}`;
    const created = diagram(id, { ...(body as object), id } as Partial<DiagramDto>);
    diagrams.set(id, created);
    wire(id);
    return [201, created];
  };
  fake.routes[`POST ${base}/graph`] = ({ body }) => [200, computeGraph(body as GraphQueryDto)];
  Object.assign(fake.routes, extra);
  return { fake, diagrams, graphOverrides, calls: (method, part) => fake.calls.filter((c) => c.method === method && c.path.includes(part)) };
}
