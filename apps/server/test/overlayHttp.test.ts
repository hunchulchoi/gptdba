import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DatabaseMetadata } from "@gptdba/core";
import { hasTestDatabase } from "./support/pgTestDb";
import { Stack, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const kinds: ("memory" | "postgres")[] = hasTestDatabase ? ["memory", "postgres"] : ["memory"];
const enc = encodeURIComponent;
const t = (n: number) => `table:public.t${n}`;
const col = (n: number, name: string) => `column:public.t${n}.${name}`;
const PROC = "procedure:public.p1";
const VIEW = "view:public.v1";

/** t0 <- t1 <- t2 (t(n).ref_id references t(n-1).id), a view with a column and a procedure. */
function fixture(options: { without?: string[] } = {}): DatabaseMetadata {
  const base = generatedMetadata(3);
  // A known row count makes the PostgreSQL store write an automatic usage-status overlay at publish (GPTWEB-17);
  // these tests start from objects without overlays (the auto-overlay case has its own test).
  base.objects = base.objects.map(({ rowCount: _rowCount, ...rest }) => rest as typeof base.objects[number]);
  base.objects.push({ id: VIEW, schemaId: "schema:public", name: "v1", kind: "view", searchText: "v1" });
  base.objects.push({ id: PROC, schemaId: "schema:public", name: "p1", kind: "procedure", searchText: "p1", signature: [] });
  base.columns.push({ id: "column:public.v1.id", tableId: VIEW, name: "id", ordinal: 1, dataType: "integer", nullable: true, searchText: "id" });
  const gone = new Set(options.without ?? []);
  return {
    ...base,
    objects: base.objects.filter((o) => !gone.has(o.id)),
    columns: base.columns.filter((c) => !gone.has(c.tableId)),
    primaryKeys: base.primaryKeys.filter((k) => !gone.has(k.tableId)),
    indexes: base.indexes.filter((k) => !gone.has(k.tableId)),
    foreignKeys: base.foreignKeys.filter((f) => !gone.has(f.sourceTableId) && !gone.has(f.targetTableId)),
  };
}

describe.each(kinds)("team overlay editing over HTTP (%s)", (kind) => {
  let s: Stack;
  let root: string;
  let n = 0;

  beforeAll(async () => {
    s = await makeStack(kind);
    root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
  });
  afterAll(async () => {
    await s.runner.idle();
    await s.cleanup();
  });

  async function newConnection(metadata: DatabaseMetadata | null = fixture()): Promise<string> {
    n += 1;
    const res = await request(s, "POST", "/connections", {
      cookie: root,
      body: { name: `o${n}-${kind}`, adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: "Sup3r-Unique-Db-Password!", options: { ssl: true } },
    });
    expect(res.status).toBe(201);
    if (metadata) {
      await collect(res.body.id, metadata);
    }
    return res.body.id as string;
  }
  async function collect(cid: string, metadata: DatabaseMetadata): Promise<string> {
    s.fake.onCollect = async () => metadata;
    const res = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
    expect(res.status).toBe(202);
    await until(async () => ["succeeded", "failed"].includes((await request(s, "GET", `/connections/${cid}/collections/${res.body.collectionId}`, { cookie: root })).body.status));
    await s.runner.idle();
    return res.body.collectionId as string;
  }
  async function member(level: "read" | "edit" | null, cid: string, name?: string) {
    const user = await createUser(s, name ? { login: name } : {});
    if (level) {
      await s.grants.grant(cid, { userId: user.id, level, canPreview: false }, null);
    }
    return { user, cookie: (await login(s, user)).cookie };
  }
  const objUrl = (cid: string, oid: string) => `/connections/${cid}/overlays/objects/${enc(oid)}`;
  const colUrl = (cid: string, id: string) => `/connections/${cid}/overlays/columns/${enc(id)}`;
  const relUrl = (cid: string, rid = "") => `/connections/${cid}/overlays/relations${rid ? `/${rid}` : ""}`;
  const putObject = (cid: string, cookie: string, oid: string, body: object) => request(s, "PUT", objUrl(cid, oid), { cookie, body });
  const relBody = (over: object = {}) => ({ relationType: "virtual_fk", sourceTableId: t(1), sourceColumnId: col(1, "note"), targetTableId: t(2), targetColumnId: col(2, "note"), label: "notes", ...over });

  it("declares every overlay route with its connection right", () => {
    const routes = s.app.accessRoutes.map((r) => `${r.method} ${r.url} ${r.access}`);
    expect(routes).toEqual(
      expect.arrayContaining([
        "PUT /connections/:cid/overlays/objects/:oid edit",
        "DELETE /connections/:cid/overlays/objects/:oid edit",
        "PUT /connections/:cid/overlays/columns/:columnId edit",
        "DELETE /connections/:cid/overlays/columns/:columnId edit",
        "GET /connections/:cid/overlays/relations read",
        "POST /connections/:cid/overlays/relations edit",
        "PUT /connections/:cid/overlays/relations/:rid edit",
        "DELETE /connections/:cid/overlays/relations/:rid edit",
        "GET /connections/:cid/overlays/history read",
        "GET /connections/:cid/overlays/tags read",
        "GET /connections/:cid/overlays/objects read",
        "GET /connections/:cid/favorites read",
        "PUT /connections/:cid/favorites/:oid read",
        "DELETE /connections/:cid/favorites/:oid read",
      ]),
    );
  });

  describe("permissions", () => {
    it("read users read but never write; strangers get 404 everywhere; edit users write", async () => {
      const cid = await newConnection();
      const reader = await member("read", cid);
      const editor = await member("edit", cid);
      const stranger = await member(null, cid);
      const writes: [string, string, object | undefined][] = [
        ["PUT", objUrl(cid, t(0)), { expectedVersion: null, comment: "x" }],
        ["DELETE", `${objUrl(cid, t(0))}?expectedVersion=1`, undefined],
        ["PUT", colUrl(cid, col(0, "id")), { objectId: t(0), expectedVersion: null, comment: "x" }],
        ["DELETE", `${colUrl(cid, col(0, "id"))}?expectedVersion=1`, undefined],
        ["POST", relUrl(cid), relBody()],
        ["PUT", relUrl(cid, "00000000-0000-4000-8000-0000000000aa"), relBody({ expectedVersion: 1 })],
        ["DELETE", `${relUrl(cid, "00000000-0000-4000-8000-0000000000aa")}?expectedVersion=1`, undefined],
      ];
      for (const [method, url, body] of writes) {
        const denied = await request(s, method as "PUT", url, { cookie: reader.cookie, body });
        expect(denied.status, `${method} ${url}`).toBe(403);
        expect(denied.body.code).toBe("FORBIDDEN");
        const hidden = await request(s, method as "PUT", url, { cookie: stranger.cookie, body });
        expect(hidden.status, `${method} ${url}`).toBe(404);
      }
      for (const url of [`/connections/${cid}/overlays/relations`, `/connections/${cid}/overlays/history`, `/connections/${cid}/overlays/tags`, `/connections/${cid}/overlays/objects?tag=a`, `/connections/${cid}/favorites`]) {
        expect((await request(s, "GET", url, { cookie: reader.cookie })).status, url).toBe(200);
        expect((await request(s, "GET", url, { cookie: stranger.cookie })).status, url).toBe(404);
      }
      expect((await request(s, "PUT", `/connections/${cid}/favorites/${enc(t(0))}`, { cookie: stranger.cookie })).status).toBe(404);
      expect((await putObject(cid, editor.cookie, t(0), { expectedVersion: null, comment: "by editor" })).status).toBe(200);
      expect((await request(s, "POST", relUrl(cid), { cookie: editor.cookie, body: relBody() })).status).toBe(201);
    });

    it("favorites are personal: users never see each other's, any reader may favorite, calls are idempotent", async () => {
      const cid = await newConnection();
      const a = await member("read", cid);
      const b = await member("read", cid);
      const fav = (oid: string) => `/connections/${cid}/favorites/${enc(oid)}`;
      expect((await request(s, "PUT", fav(t(0)), { cookie: a.cookie })).status).toBe(204);
      expect((await request(s, "PUT", fav(t(0)), { cookie: a.cookie })).status).toBe(204);
      expect((await request(s, "PUT", fav(VIEW), { cookie: a.cookie })).status).toBe(204);
      expect((await request(s, "PUT", fav(t(1)), { cookie: b.cookie })).status).toBe(204);
      expect((await request(s, "GET", `/connections/${cid}/favorites`, { cookie: a.cookie })).body).toEqual({ objectIds: [t(0), VIEW] });
      expect((await request(s, "GET", `/connections/${cid}/favorites`, { cookie: b.cookie })).body).toEqual({ objectIds: [t(1)] });
      expect((await request(s, "DELETE", fav(t(1)), { cookie: a.cookie })).status).toBe(204); // not a's: no effect on b
      expect((await request(s, "GET", `/connections/${cid}/favorites`, { cookie: b.cookie })).body.objectIds).toEqual([t(1)]);
      expect((await request(s, "DELETE", fav(t(0)), { cookie: a.cookie })).status).toBe(204);
      expect((await request(s, "DELETE", fav(t(0)), { cookie: a.cookie })).status).toBe(204);
      expect((await request(s, "GET", `/connections/${cid}/favorites`, { cookie: a.cookie })).body.objectIds).toEqual([VIEW]);
      expect((await request(s, "PUT", fav("table:public.nope"), { cookie: a.cookie })).status).toBe(404);
    });
  });

  describe("object overlays", () => {
    it("creates, merges, clears and deletes with optimistic versions; detail shows the team comment first", async () => {
      const cid = await newConnection();
      const created = await putObject(cid, root, t(0), { expectedVersion: null, comment: "Team text", note: "n1", tags: ["billing", " core "], usageStatus: "active" });
      expect(created.status).toBe(200);
      expect(created.body.overlay).toMatchObject({ version: 1, comment: "Team text", note: "n1", tags: ["billing", "core"], usageStatus: "active", usageStatusSource: "manual" });
      const detail = await request(s, "GET", `/connections/${cid}/objects/${enc(t(0))}`, { cookie: root });
      expect(detail.body.effectiveComment).toBe("Team text");
      expect(detail.body.overlay.version).toBe(1);

      const merged = await putObject(cid, root, t(0), { expectedVersion: 1, note: "" });
      expect(merged.body.overlay).toMatchObject({ version: 2, comment: "Team text", tags: ["billing", "core"] });
      expect(merged.body.overlay.note).toBeUndefined();

      expect((await request(s, "DELETE", `${objUrl(cid, t(0))}?expectedVersion=1`, { cookie: root })).status).toBe(409);
      expect((await request(s, "DELETE", `${objUrl(cid, t(0))}?expectedVersion=2`, { cookie: root })).status).toBe(204);
      expect((await request(s, "GET", `/connections/${cid}/objects/${enc(t(0))}`, { cookie: root })).body.overlay).toBeNull();
    });

    it("answers a lost race with 409 VERSION_CONFLICT and the current value (null when deleted), nothing else", async () => {
      const cid = await newConnection();
      await putObject(cid, root, t(0), { expectedVersion: null, comment: "v1" });
      await putObject(cid, root, t(0), { expectedVersion: 1, comment: "v2" });
      const stale = await putObject(cid, root, t(0), { expectedVersion: 1, comment: "mine" });
      expect(stale.status).toBe(409);
      expect(Object.keys(stale.body).sort()).toEqual(["code", "current", "message"]);
      expect(stale.body.code).toBe("VERSION_CONFLICT");
      expect(stale.body.current).toMatchObject({ version: 2, comment: "v2" });
      const again = await putObject(cid, root, t(0), { expectedVersion: null, comment: "dup create" });
      expect(again.status).toBe(409);
      expect(again.body.current.version).toBe(2);
      await request(s, "DELETE", `${objUrl(cid, t(0))}?expectedVersion=2`, { cookie: root });
      const gone = await putObject(cid, root, t(0), { expectedVersion: 2, comment: "late" });
      expect(gone.status).toBe(409);
      expect(gone.body.current).toBeNull();
      const goneDelete = await request(s, "DELETE", `${objUrl(cid, t(0))}?expectedVersion=2`, { cookie: root });
      expect(goneDelete.status).toBe(409);
      expect(goneDelete.body.current).toBeNull();
    });

    it("validates input (422) and unknown objects (404)", async () => {
      const cid = await newConnection();
      expect((await putObject(cid, root, "table:public.nope", { expectedVersion: null, comment: "x" })).status).toBe(404);
      const bad = async (body: object) => {
        const res = await putObject(cid, root, t(0), { expectedVersion: null, ...body });
        expect(res.status, JSON.stringify(body)).toBe(422);
        expect(res.body.code).toBe("INVALID_ARGUMENT");
      };
      await bad({ tags: ["a,b"] });
      await bad({ tags: ["   "] });
      await bad({ tags: ["x".repeat(51)] });
      await bad({ tags: Array.from({ length: 31 }, (_, i) => `tag${i}`) });
      await bad({ usageStatus: "weird" });
      await bad({ comment: "c".repeat(4001) });
      await bad({ note: "c".repeat(4001) });
      const ok = await putObject(cid, root, t(0), { expectedVersion: null, tags: ["Billing", "billing", "BILLING", "x".repeat(50), ...Array.from({ length: 28 }, (_, i) => `t${i}`)] });
      expect(ok.status).toBe(200);
      expect(ok.body.overlay.tags).toHaveLength(30);
      expect(ok.body.overlay.tags[0]).toBe("Billing");
      expect((await request(s, "PUT", objUrl(cid, t(1)), { cookie: root, body: { comment: "no version" } })).status).toBe(400);
    });

    it("keeps an overlay editable and deletable after its object vanished, but will not create one for it", async () => {
      const cid = await newConnection();
      await putObject(cid, root, t(2), { expectedVersion: null, comment: "old table", tags: ["legacy"] });
      await collect(cid, fixture({ without: [t(2)] }));
      expect((await request(s, "GET", `/connections/${cid}/objects/${enc(t(2))}`, { cookie: root })).status).toBe(404);
      const edited = await putObject(cid, root, t(2), { expectedVersion: 1, comment: "still editable" });
      expect(edited.status).toBe(200);
      expect(edited.body.overlay.version).toBe(2);
      expect((await request(s, "DELETE", `${objUrl(cid, t(2))}?expectedVersion=2`, { cookie: root })).status).toBe(204);
      expect((await putObject(cid, root, t(2), { expectedVersion: null, comment: "new" })).status).toBe(404);
    });

    it("survives re-collection of the same object id", async () => {
      const cid = await newConnection();
      await putObject(cid, root, t(1), { expectedVersion: null, comment: "Team wording", tags: ["keep"] });
      await request(s, "PUT", colUrl(cid, col(1, "note")), { cookie: root, body: { objectId: t(1), expectedVersion: null, comment: "col text" } });
      await collect(cid, fixture());
      const detail = await request(s, "GET", `/connections/${cid}/objects/${enc(t(1))}`, { cookie: root });
      expect(detail.body.overlay).toMatchObject({ version: 1, comment: "Team wording", tags: ["keep"] });
      expect(detail.body.effectiveComment).toBe("Team wording");
      const columns = await request(s, "GET", `/connections/${cid}/objects/${enc(t(1))}/columns`, { cookie: root });
      const note = columns.body.columns.find((c: { name: string }) => c.name === "note");
      expect(note.overlay).toMatchObject({ comment: "col text", personalInfo: false });
      expect(note.effectiveComment).toBe("col text");
    });
  });

  it.runIf(kind === "postgres")("an automatic usage-status overlay written by the collection is a normal version 1 to edit against", async () => {
    const withRows = fixture();
    withRows.objects = withRows.objects.map((o) => (o.id === t(1) ? { ...o, rowCount: 25 } : o));
    const cid = await newConnection(withRows);
    const create = await putObject(cid, root, t(1), { expectedVersion: null, comment: "mine" });
    expect(create.status).toBe(409);
    expect(create.body.current).toMatchObject({ version: 1, usageStatus: "active", usageStatusSource: "auto" });
    const edit = await putObject(cid, root, t(1), { expectedVersion: 1, comment: "mine" });
    expect(edit.body.overlay).toMatchObject({ version: 2, comment: "mine", usageStatus: "active", usageStatusSource: "auto" });
  });

  describe("column overlays", () => {
    it("writes with versions, shows in the column list and reports conflicts with the current value", async () => {
      const cid = await newConnection();
      const id = col(0, "note");
      const created = await request(s, "PUT", colUrl(cid, id), { cookie: root, body: { objectId: t(0), expectedVersion: null, comment: "c", personalInfo: true, encrypted: false } }); // the legacy flag is ignored on this path
      expect(created.status).toBe(200);
      expect(created.body.overlay).toMatchObject({ version: 1, comment: "c", personalInfo: false, encrypted: false });
      const kept = await request(s, "PUT", colUrl(cid, id), { cookie: root, body: { objectId: t(0), expectedVersion: 1, encrypted: true } });
      expect(kept.body.overlay).toMatchObject({ version: 2, comment: "c", personalInfo: false, encrypted: true });
      const stale = await request(s, "PUT", colUrl(cid, id), { cookie: root, body: { objectId: t(0), expectedVersion: 1, comment: "mine" } });
      expect(stale.status).toBe(409);
      expect(stale.body.current).toMatchObject({ version: 2, comment: "c" });
      expect((await request(s, "DELETE", `${colUrl(cid, id)}?expectedVersion=2`, { cookie: root })).status).toBe(204);
      const gone = await request(s, "DELETE", `${colUrl(cid, id)}?expectedVersion=2`, { cookie: root });
      expect(gone.status).toBe(409);
      expect(gone.body.current).toBeNull();
    });

    it("rejects columns of non-relational objects, of other tables and of unknown objects (422)", async () => {
      const cid = await newConnection();
      const put = (id: string, objectId: string) => request(s, "PUT", colUrl(cid, id), { cookie: root, body: { objectId, expectedVersion: null, comment: "x" } });
      for (const [id, objectId] of [
        [col(0, "id"), PROC],
        [col(1, "id"), t(0)],
        [col(0, "id"), "table:public.nope"],
        ["column:public.t0.missing", t(0)],
      ] as const) {
        const res = await put(id, objectId);
        expect(res.status, `${id} ${objectId}`).toBe(422);
        expect(res.body.code).toBe("INVALID_ARGUMENT");
      }
      expect((await put("column:public.v1.id", VIEW)).status).toBe(200);
    });
  });

  describe("relations", () => {
    it("creates, lists (all or per object), updates label and note, and deletes", async () => {
      const cid = await newConnection();
      const created = await request(s, "POST", relUrl(cid), { cookie: root, body: relBody({ note: "n" }) });
      expect(created.status).toBe(201);
      expect(created.body).toMatchObject({ version: 1, relationType: "virtual_fk", sourceTableId: t(1), targetTableId: t(2), label: "notes", note: "n" });
      expect(created.body.id).toMatch(/^[0-9a-f-]{36}$/);
      const semantic = await request(s, "POST", relUrl(cid), { cookie: root, body: { relationType: "semantic", sourceTableId: t(0), targetTableId: VIEW, label: "feeds" } });
      expect(semantic.status).toBe(201);
      const all = await request(s, "GET", relUrl(cid), { cookie: root });
      expect(all.body.relations).toHaveLength(2);
      const forT2 = await request(s, "GET", `${relUrl(cid)}?objectId=${enc(t(2))}`, { cookie: root });
      expect(forT2.body.relations.map((r: { id: string }) => r.id)).toEqual([created.body.id]);
      const updated = await request(s, "PUT", relUrl(cid, created.body.id), { cookie: root, body: relBody({ label: "renamed", expectedVersion: 1 }) }); // omitted note is cleared (full replacement)
      expect(updated.status).toBe(200);
      expect(updated.body).toMatchObject({ version: 2, label: "renamed" });
      expect(updated.body.note).toBeUndefined();
      const stale = await request(s, "PUT", relUrl(cid, created.body.id), { cookie: root, body: relBody({ label: "late", expectedVersion: 1 }) });
      expect(stale.status).toBe(409);
      expect(stale.body.current).toMatchObject({ version: 2, label: "renamed" });
      expect((await request(s, "PUT", relUrl(cid, created.body.id), { cookie: root, body: relBody({ label: "late" }) })).status).toBe(422); // expectedVersion required
      expect((await request(s, "PUT", relUrl(cid, created.body.id), { cookie: root, body: relBody({ targetColumnId: col(2, "id"), expectedVersion: 2 }) })).status).toBe(422); // endpoints are fixed
      expect((await request(s, "DELETE", `${relUrl(cid, created.body.id)}?expectedVersion=2`, { cookie: root })).status).toBe(204);
      const gone = await request(s, "DELETE", `${relUrl(cid, created.body.id)}?expectedVersion=2`, { cookie: root });
      expect(gone.status).toBe(409);
      expect(gone.body.current).toBeNull();
    });

    it("keeps virtual-FK endpoints unique under concurrent creates with different labels (one 201, one 422, one row)", async () => {
      const cid = await newConnection();
      const replies = await Promise.all(["first", "second", "third"].map((label) => request(s, "POST", relUrl(cid), { cookie: root, body: relBody({ label }) })));
      expect(replies.map((r) => r.status).sort()).toEqual([201, 422, 422]);
      expect((await request(s, "GET", relUrl(cid), { cookie: root })).body.relations).toHaveLength(1);
    });

    it("blocks wrong relations with 422 for every rule", async () => {
      const cid = await newConnection();
      const reject = async (name: string, body: object) => {
        const res = await request(s, "POST", relUrl(cid), { cookie: root, body });
        expect(res.status, name).toBe(422);
        expect(res.body.code, name).toBe("INVALID_ARGUMENT");
        return res;
      };
      await reject("unknown source table", relBody({ sourceTableId: "table:public.nope" }));
      await reject("unknown target table", relBody({ targetTableId: "table:public.nope" }));
      await reject("procedure endpoint", relBody({ targetTableId: PROC }));
      await reject("source column of another table", relBody({ sourceColumnId: col(0, "note") }));
      await reject("target column of another table", relBody({ targetColumnId: col(0, "note") }));
      await reject("unknown column", relBody({ sourceColumnId: "column:public.t1.nope" }));
      await reject("virtual fk without columns", { relationType: "virtual_fk", sourceTableId: t(1), targetTableId: t(2), label: "x" });
      await reject("virtual fk without target column", relBody({ targetColumnId: undefined }));
      await reject("same column to itself", relBody({ targetTableId: t(1), targetColumnId: col(1, "note") }));
      await reject("empty label", relBody({ label: "  " }));
      await reject("label too long", relBody({ label: "l".repeat(201) }));
      await reject("note too long", relBody({ note: "n".repeat(4001) }));
      await reject("bad type", relBody({ relationType: "magic" }));
      const real = await reject("duplicate of a collected foreign key", relBody({ sourceTableId: t(1), sourceColumnId: col(1, "ref_id"), targetTableId: t(0), targetColumnId: col(0, "id") }));
      expect(real.body.message).toContain("이미 실제 FK");
      expect((await request(s, "POST", relUrl(cid), { cookie: root, body: relBody() })).status).toBe(201);
      const dup = await reject("duplicate virtual fk", relBody({ label: "another label" }));
      expect(dup.body.message).toContain("이미");
      // a different column pair and a semantic link over the same tables are fine
      expect((await request(s, "POST", relUrl(cid), { cookie: root, body: relBody({ sourceColumnId: col(1, "id"), targetColumnId: col(2, "id"), label: "ids" }) })).status).toBe(201);
      expect((await request(s, "POST", relUrl(cid), { cookie: root, body: { relationType: "semantic", sourceTableId: t(1), targetTableId: t(2), label: "sem" } })).status).toBe(201);
      expect((await request(s, "POST", relUrl(cid), { cookie: root, body: { relationType: "semantic", sourceTableId: t(1), targetTableId: t(2), label: "sem" } })).status).toBe(422); // exact duplicate
    });

    it("lets a relation whose tables vanished be relabelled and deleted", async () => {
      const cid = await newConnection();
      const created = await request(s, "POST", relUrl(cid), { cookie: root, body: relBody() });
      await collect(cid, fixture({ without: [t(2)] }));
      expect((await request(s, "POST", relUrl(cid), { cookie: root, body: relBody({ label: "again" }) })).status).toBe(422);
      const edited = await request(s, "PUT", relUrl(cid, created.body.id), { cookie: root, body: relBody({ label: "renamed", expectedVersion: 1 }) });
      expect(edited.status).toBe(200);
      expect((await request(s, "DELETE", `${relUrl(cid, created.body.id)}?expectedVersion=2`, { cookie: root })).status).toBe(204);
    });
  });

  describe("history, tags and tagged objects", () => {
    it("lists newest first with actor names, filters and pages with before", async () => {
      const cid = await newConnection();
      const alice = await member("edit", cid, "alice");
      await putObject(cid, alice.cookie, t(0), { expectedVersion: null, comment: "one" });
      await putObject(cid, root, t(0), { expectedVersion: 1, comment: "two" });
      await putObject(cid, alice.cookie, t(0), { expectedVersion: 2, comment: "three" });
      await request(s, "PUT", colUrl(cid, col(0, "id")), { cookie: root, body: { objectId: t(0), expectedVersion: null, comment: "col" } });
      const all = await request(s, "GET", `/connections/${cid}/overlays/history`, { cookie: alice.cookie });
      expect(all.status).toBe(200);
      expect(all.body.entries.map((e: { targetType: string; action: string; version: number }) => `${e.targetType}:${e.action}:${e.version}`)).toEqual(["column:create:1", "object:update:3", "object:update:2", "object:create:1"]);
      const newest = all.body.entries[1];
      expect(newest).toMatchObject({ targetKey: t(0), before: { comment: "two" }, after: { comment: "three" }, actor: { source: "user", userId: alice.user.id } });
      expect(newest.actor.displayName).toBeTruthy();
      expect(all.body.entries[0].actor.displayName).toBeTruthy();
      expect(all.body.nextBefore).toBeUndefined();

      const page1 = await request(s, "GET", `/connections/${cid}/overlays/history?limit=3`, { cookie: root });
      expect(page1.body.entries).toHaveLength(3);
      expect(page1.body.nextBefore).toBe(page1.body.entries[2].id);
      const page2 = await request(s, "GET", `/connections/${cid}/overlays/history?limit=3&before=${page1.body.nextBefore}`, { cookie: root });
      expect(page2.body.entries.map((e: { version: number }) => e.version)).toEqual([1]);
      expect(page2.body.nextBefore).toBeUndefined();

      const onlyObject = await request(s, "GET", `/connections/${cid}/overlays/history?targetType=object&targetKey=${enc(t(0))}`, { cookie: root });
      expect(onlyObject.body.entries).toHaveLength(3);
      // objectId: the object, its column overlays and relations touching it (deleted ones too), one list, same paging
      const rel = await request(s, "POST", relUrl(cid), { cookie: root, body: relBody({ sourceTableId: t(0), sourceColumnId: col(0, "note"), targetTableId: t(2), targetColumnId: col(2, "note") }) });
      await request(s, "DELETE", `${relUrl(cid, rel.body.id)}?expectedVersion=1`, { cookie: root });
      await putObject(cid, root, t(1), { expectedVersion: null, comment: "other" });
      const forObject = await request(s, "GET", `/connections/${cid}/overlays/history?objectId=${enc(t(0))}`, { cookie: root });
      expect(forObject.body.entries.map((e: { targetType: string; action: string }) => `${e.targetType}:${e.action}`)).toEqual(["relation:delete", "relation:create", "column:create", "object:update", "object:update", "object:create"]);
      const objPage1 = await request(s, "GET", `/connections/${cid}/overlays/history?objectId=${enc(t(0))}&limit=4`, { cookie: root });
      expect(objPage1.body.entries).toHaveLength(4);
      const objPage2 = await request(s, "GET", `/connections/${cid}/overlays/history?objectId=${enc(t(0))}&limit=4&before=${objPage1.body.nextBefore}`, { cookie: root });
      expect(objPage2.body.entries).toHaveLength(2);
      expect(objPage2.body.nextBefore).toBeUndefined();
      expect((await request(s, "GET", `/connections/${cid}/overlays/history?objectId=${enc(t(1))}`, { cookie: root })).body.entries).toHaveLength(1);
      expect((await request(s, "GET", `/connections/${cid}/overlays/history?before=abc`, { cookie: root })).status).toBe(422);
      expect((await request(s, "GET", `/connections/${cid}/overlays/history?limit=0`, { cookie: root })).status).toBe(400);
    });

    it("counts tags per object, lists tagged objects from the latest collection and reports dropped ones", async () => {
      const cid = await newConnection();
      await putObject(cid, root, t(0), { expectedVersion: null, tags: ["billing", "core"] });
      await putObject(cid, root, t(1), { expectedVersion: null, tags: ["billing"] });
      await putObject(cid, root, VIEW, { expectedVersion: null, tags: ["core", "view-only"] });
      expect((await request(s, "GET", `/connections/${cid}/overlays/tags`, { cookie: root })).body.tags).toEqual([
        { tag: "billing", count: 2 },
        { tag: "core", count: 2 },
        { tag: "view-only", count: 1 },
      ]);
      await collect(cid, fixture({ without: [t(1)] }));
      const tagged = await request(s, "GET", `/connections/${cid}/overlays/objects?tag=billing`, { cookie: root });
      expect(tagged.status).toBe(200);
      expect(tagged.body).toMatchObject({ connectionId: cid, tag: "billing", missingObjectIds: [t(1)] });
      expect(tagged.body.collectionId).toBeTruthy();
      expect(tagged.body.objects.map((o: { id: string }) => o.id)).toEqual([t(0)]);
      expect(tagged.body.objects[0]).toMatchObject({ name: "t0", schemaName: "public", kind: "table" });
      expect((await request(s, "GET", `/connections/${cid}/overlays/objects?tag=none`, { cookie: root })).body).toMatchObject({ objects: [], missingObjectIds: [] });
      expect((await request(s, "GET", `/connections/${cid}/overlays/objects`, { cookie: root })).status).toBe(400);
    });
  });

  describe("search index", () => {
    const hits = async (cid: string, q: string): Promise<string[]> => (await request(s, "GET", `/connections/${cid}/search?q=${enc(q)}`, { cookie: root })).body.hits.map((h: { object: { id: string } }) => h.object.id);

    it("finds an object by a freshly edited tag or note without a new collection", async () => {
      const cid = await newConnection();
      await s.indexer.reindex(cid);
      expect(await hits(cid, "zebrafish")).toEqual([]);
      await putObject(cid, root, t(1), { expectedVersion: null, tags: ["zebrafish"], note: "quokkanote" });
      await until(async () => (await hits(cid, "zebrafish")).includes(t(1)));
      await until(async () => (await hits(cid, "quokkanote")).includes(t(1)));
      await putObject(cid, root, t(1), { expectedVersion: 1, tags: [] });
      await until(async () => !(await hits(cid, "zebrafish")).includes(t(1)));
    });

    it("indexes column overlay comments, both on write and in a full reindex", async () => {
      const cid = await newConnection();
      await s.indexer.reindex(cid);
      await request(s, "PUT", colUrl(cid, col(0, "note")), { cookie: root, body: { objectId: t(0), expectedVersion: null, comment: "wombatcolumn", note: "platypusmemo" } });
      await until(async () => (await hits(cid, "wombatcolumn")).includes(t(0)));
      await s.indexer.reindex(cid, { force: true });
      expect(await hits(cid, "wombatcolumn")).toContain(t(0));
      expect(await hits(cid, "platypusmemo")).toContain(t(0));
    });

    it("skips the single-object refresh while the index is behind; the full reindex then carries the edit", async () => {
      const cid = await newConnection();
      await s.indexer.reindex(cid);
      await collect(cid, fixture()); // a newer collection: the index is now behind (the runner's own reindex may race; force order below)
      await s.runner.idle();
      await putObject(cid, root, t(2), { expectedVersion: null, tags: ["lemurtag"] });
      await s.indexer.reindex(cid, { force: true });
      expect(await hits(cid, "lemurtag")).toContain(t(2));
      expect((await s.indexer.refreshObjects(cid, [t(2)])).status).toBe("refreshed");
    });

    it("is searchable right after the save returns (the response waits for the refresh)", async () => {
      const cid = await newConnection();
      await s.indexer.reindex(cid);
      expect((await putObject(cid, root, t(1), { expectedVersion: null, tags: ["narwhal"] })).status).toBe(200);
      expect(await hits(cid, "narwhal")).toContain(t(1));
      expect((await request(s, "PUT", colUrl(cid, col(1, "note")), { cookie: root, body: { objectId: t(1), expectedVersion: null, comment: "axolotlcomment" } })).status).toBe(200);
      expect(await hits(cid, "axolotlcomment")).toContain(t(1));
    });

    it("repairs a failed refresh in the ordinary reconcile (same collection) and responds without waiting forever on a stuck one", async () => {
      const cid = await newConnection();
      await s.indexer.reindex(cid);
      const original = s.indexer.refreshObjects.bind(s.indexer);
      s.indexer.refreshObjects = async () => {
        throw new Error("index down");
      };
      try {
        await putObject(cid, root, t(1), { expectedVersion: null, tags: ["capybara"] });
        await request(s, "PUT", colUrl(cid, col(2, "note")), { cookie: root, body: { objectId: t(2), expectedVersion: null, comment: "okapicolumn" } });
      } finally {
        s.indexer.refreshObjects = original;
      }
      expect(await hits(cid, "capybara")).toEqual([]);
      expect((await s.indexer.reindex(cid)).status).toBe("current");
      expect(await hits(cid, "capybara")).toContain(t(1));
      expect(await hits(cid, "okapicolumn")).toContain(t(2));
    });

    it("a failing index refresh does not fail the write", async () => {
      const cid = await newConnection();
      const original = s.indexer.refreshObjects.bind(s.indexer);
      s.indexer.refreshObjects = async () => {
        throw new Error("index down");
      };
      try {
        expect((await putObject(cid, root, t(0), { expectedVersion: null, tags: ["x"] })).status).toBe(200);
      } finally {
        s.indexer.refreshObjects = original;
      }
    });
  });
});

describe("search refresh wait", () => {
  it("answers success after the wait budget when the refresh hangs", async () => {
    const s = await makeStack("memory", { searchRefreshWaitMs: 150 });
    try {
      const root = (await login(s, await createUser(s, { login: "root", admin: true }))).cookie;
      const created = await request(s, "POST", "/connections", {
        cookie: root,
        body: { name: "slow", adapterId: "fake", host: "db.internal", port: 5432, databaseName: "app", username: "reader", password: "Sup3r-Unique-Db-Password!", options: { ssl: true } },
      });
      const cid = created.body.id as string;
      s.fake.onCollect = async () => fixture();
      const run = await request(s, "POST", `/connections/${cid}/collections`, { cookie: root });
      await until(async () => (await request(s, "GET", `/connections/${cid}/collections/${run.body.collectionId}`, { cookie: root })).body.status === "succeeded");
      await s.runner.idle();
      s.indexer.refreshObjects = () => new Promise(() => undefined);
      const started = Date.now();
      const res = await request(s, "PUT", `/connections/${cid}/overlays/objects/${enc(t(0))}`, { cookie: root, body: { expectedVersion: null, comment: "x" } });
      expect(res.status).toBe(200);
      expect(Date.now() - started).toBeLessThan(1500);
    } finally {
      await s.cleanup();
    }
  });
});
