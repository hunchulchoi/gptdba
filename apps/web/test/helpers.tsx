import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { useState } from "react";
import { afterEach } from "vitest";
import { App } from "../src/App";
import type { LayoutFn } from "../src/lib/erdLayout";

afterEach(() => {
  cleanup();
  try {
    sessionStorage.clear();
  } catch {
    // ignore
  }
});

type HandlerResult = [number, unknown] | Response;
export type Handler = (req: { url: URL; method: string; body: unknown }) => HandlerResult | Promise<HandlerResult>;
export interface FakeFetch {
  (input: string, init?: RequestInit): Promise<Response>;
  routes: Record<string, Handler>;
  calls: { method: string; path: string; body: unknown }[];
}

/** Routes by "METHOD /pathname" (pathname as sent, still encoded); the query string is available on `req.url`. */
export function makeFetch(routes: Record<string, Handler>): FakeFetch {
  const fake = (async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://localhost");
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    fake.calls.push({ method, path: url.pathname + url.search, body });
    const handler = fake.routes[`${method} ${url.pathname}`];
    if (!handler) {
      return new Response(JSON.stringify({ code: "UNMOCKED", message: `${method} ${url.pathname}` }), { status: 500 });
    }
    const result = await handler({ url, method, body });
    if (result instanceof Response) {
      return result;
    }
    const [status, payload] = result;
    return status === 204 ? new Response(null, { status }) : new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  }) as FakeFetch;
  fake.routes = routes;
  fake.calls = [];
  return fake;
}

const notFound: [number, unknown] = [404, { code: "NOT_FOUND", message: "not found" }];

export interface Scenario {
  cid?: string;
  level?: string;
  isSystemAdmin?: boolean;
  collections?: unknown[];
  schemas?: { id: string; name: string }[] | "none";
  objects?: unknown[];
}

export const CID = "11111111-1111-4111-8111-111111111111";
export const COL = "22222222-2222-4222-8222-222222222222";

export function summary(over: Record<string, unknown> = {}) {
  return {
    id: COL,
    connectionId: CID,
    status: "succeeded",
    phase: "done",
    requestedBy: null,
    createdAt: "2026-01-01T00:00:00Z",
    startedAt: "2026-01-01T00:00:01Z",
    finishedAt: "2026-01-01T00:01:00Z",
    publishedAt: "2026-01-01T00:01:00Z",
    pinned: false,
    adapterId: "postgres",
    serverVersion: "16",
    counts: { objects: 3, columns: 9, foreignKeys: 1 },
    errorCode: null,
    errorMessage: null,
    source: "adapter",
    ...over,
  };
}

export const obj = (name: string, kind: string, schemaId = "s-public", schemaName = "public") => ({ id: `${kind}:${schemaName}.${name}`, schemaId, schemaName, name, kind });

export function scenario(s: Scenario = {}): Record<string, Handler> {
  const cid = s.cid ?? CID;
  const base = `/api/v1/connections/${cid}`;
  const objects = s.objects ?? [obj("t0", "table"), obj("v1", "view"), obj("seq1", "sequence")];
  const schemas = s.schemas ?? [{ id: "s-public", name: "public" }];
  return {
    "GET /api/v1/auth/me": () => [
      200,
      {
        user: { id: "u1", login: "kim", displayName: "김철수", isSystemAdmin: s.isSystemAdmin ?? false },
        connections: [{ connectionId: cid, level: s.level ?? "read", canPreview: false }],
      },
    ],
    "GET /api/v1/auth/passkeys": () => [200, { passkeys: [] }],
    "GET /api/v1/admin/users/u2/passkeys": () => [200, { passkeys: [] }],
    "GET /api/v1/connections": () => [
      200,
      { connections: [{ id: cid, name: "운영 DB", adapterId: "postgres", host: "db.local", port: 5432, databaseName: "app", username: "ro", options: {}, hasPassword: true, createdBy: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }] },
    ],
    [`GET ${base}`]: () => [200, { id: cid, name: "운영 DB", adapterId: "postgres", host: "db.local", port: 5432, databaseName: "app", username: "ro", options: {}, hasPassword: true, createdBy: null, createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z" }],
    [`GET ${base}/collections`]: () => [200, { connectionId: cid, collections: s.collections ?? [summary()] }],
    [`GET ${base}/schemas`]: () => (schemas === "none" ? notFound : [200, { connectionId: cid, collectionId: COL, schemas }]),
    [`GET ${base}/objects`]: ({ url }) => {
      const schema = url.searchParams.get("schema");
      const list = (objects as { schemaId: string }[]).filter((o) => !schema || o.schemaId === schema);
      return [200, { connectionId: cid, collectionId: COL, objects: list }];
    },
    // GPTWEB-11 defaults: nothing favourited/tagged/related, no history.
    [`GET ${base}/favorites`]: () => [200, { objectIds: [] }],
    // GPTWEB-28 default: empty glossary (naming checks off).
    [`GET ${base}/naming`]: () => [200, { connectionId: cid, collectionId: COL, glossaryVersion: 0, violations: [], summary: { columns: 0, compliant: 0, errors: 0, warnings: 0, excepted: 0 } }],
    [`GET ${base}/overlays/tags`]: () => [200, { tags: [] }],
    [`GET ${base}/overlays/relations`]: () => [200, { relations: [] }],
    [`GET ${base}/overlays/history`]: () => [200, { entries: [] }],
    [`GET ${base}/objects/table%3Apublic.t0`]: () => [200, { connectionId: cid, collectionId: COL, object: obj("t0", "table"), overlay: { version: 1, tags: ["핵심", "결제"], updatedAt: "2026-01-01T00:00:00Z" }, effectiveComment: "주문 테이블" }],
    [`GET ${base}/objects/table%3Apublic.t0/columns`]: () => [
      200,
      {
        connectionId: cid,
        collectionId: COL,
        objectId: "table:public.t0",
        columns: [
          { id: "k1", name: "id", ordinal: 1, dataType: "bigint", nullable: false, overlay: null },
          { id: "k2", name: "memo", ordinal: 2, dataType: "text", nullable: true, overlay: null, effectiveComment: "비고" },
        ],
      },
    ],
  };
}

function Probe() {
  const l = useLocation();
  const navigate = useNavigate();
  const [target, setTarget] = useState("/");
  return (
    <div>
      <div data-testid="location">{l.pathname + l.search}</div>
      <button type="button" onClick={() => navigate(-1)}>
        test-back
      </button>
      <input aria-label="test-path" value={target} onChange={(e) => setTarget(e.target.value)} />
      <button type="button" onClick={() => navigate(target)}>
        test-go
      </button>
    </div>
  );
}

/** Deterministic stand-in for ELK: one column per node. */
export const gridLayout: LayoutFn = async ({ nodes }) => Object.fromEntries(nodes.map((n, i) => [n.id, { x: i * 300, y: 0 }]));

export function renderApp(entry: string, fake: FakeFetch, props: { pollIntervalMs?: number; erdLayout?: LayoutFn; layoutSaveDebounceMs?: number; onClient?: (c: import("@tanstack/react-query").QueryClient) => void; saveBlob?: (blob: Blob, filename: string) => void; webauthn?: import("../src/api/webauthn").Webauthn } = {}) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <App fetch={fake} pollIntervalMs={props.pollIntervalMs ?? 20} erdLayout={props.erdLayout ?? gridLayout} layoutSaveDebounceMs={props.layoutSaveDebounceMs ?? 30} onClient={props.onClient} saveBlob={props.saveBlob} webauthn={props.webauthn} />
      <Probe />
    </MemoryRouter>,
  );
}

/** Navigate inside the MemoryRouter without a click path (test-only controls rendered by Probe). */
export function goTo(path: string) {
  fireEvent.change(screen.getByLabelText("test-path"), { target: { value: path } });
  fireEvent.click(screen.getByRole("button", { name: "test-go" }));
}
