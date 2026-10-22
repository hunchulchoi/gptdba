import { afterEach, describe, expect, it } from "vitest";
import { Stack, createUser, login, makeStack, request } from "./support/authStack";
import { until } from "./support/fakeAdapter";
import { generatedMetadata } from "./support/metadata";

const enc = encodeURIComponent;
let s: Stack | undefined;
afterEach(async () => {
  await s?.runner.shutdown();
  await s?.cleanup();
  s = undefined;
});

async function setup(options: Parameters<typeof makeStack>[1]) {
  s = await makeStack("memory", options);
  const root = await createUser(s, { login: "root", admin: true });
  const cookie = (await login(s, root)).cookie;
  const make = async (name: string) =>
    (await request(s!, "POST", "/connections", { cookie, body: { name, adapterId: "fake", host: "h", port: 5432, databaseName: "d", username: "u", password: "pw-1234" } })).body.id as string;
  return { cookie, make };
}

describe("admission over HTTP", () => {
  it("answers 429 QUEUE_FULL when the requester has too many active collections", async () => {
    const { cookie, make } = await setup({ runner: { maxConcurrent: 1, maxQueuedPerUser: 1, releaseGraceMs: 50 } });
    const [a, b] = [await make("a"), await make("b")];
    s!.fake.onCollect = () => new Promise(() => undefined);
    expect((await request(s!, "POST", `/connections/${a}/collections`, { cookie })).status).toBe(202);
    const full = await request(s!, "POST", `/connections/${b}/collections`, { cookie });
    expect(full.status).toBe(429);
    expect(full.body.code).toBe("QUEUE_FULL");
  });

  it("answers 503 COLLECTOR_UNAVAILABLE for runs and cancels on a standby instance, while reads work", async () => {
    const { cookie, make } = await setup({ runner: { requireActivation: true } });
    const a = await make("a");
    const run = await request(s!, "POST", `/connections/${a}/collections`, { cookie });
    expect(run.status).toBe(503);
    expect(run.body.code).toBe("COLLECTOR_UNAVAILABLE");
    const cancel = await request(s!, "POST", `/connections/${a}/collections/00000000-0000-4000-8000-000000000001/cancel`, { cookie });
    expect(cancel.status).toBe(503);
    expect((await request(s!, "GET", `/connections/${a}/collections`, { cookie })).status).toBe(200);
    expect((await request(s!, "GET", `/connections/${a}`, { cookie })).status).toBe(200);
  });

  it("reports the collector state on /health when wired", async () => {
    await setup({ collectorStatus: () => "standby" });
    const health = await request(s!, "GET", "/health");
    expect(health.body.collector).toBe("standby");
  });
});

describe("long object ids", () => {
  it("round-trips an id of 2048 characters and rejects 2049 with 400", async () => {
    const { cookie, make } = await setup({});
    const a = await make("a");
    const name = "x".repeat(2048 - "table:public.".length);
    const id = `table:public.${name}`;
    expect(id.length).toBe(2048);
    s!.fake.onCollect = async () => {
      const m = generatedMetadata(1);
      m.objects[0] = { ...m.objects[0], id, name };
      m.columns = [];
      m.primaryKeys = [];
      m.indexes = [];
      m.foreignKeys = [];
      return m;
    };
    const started = await request(s!, "POST", `/connections/${a}/collections`, { cookie });
    await until(async () => (await request(s!, "GET", `/connections/${a}/collections/${started.body.collectionId}`, { cookie })).body.status !== "pending" && (await request(s!, "GET", `/connections/${a}/collections/${started.body.collectionId}`, { cookie })).body.status !== "running");
    const ok = await request(s!, "GET", `/connections/${a}/objects/${enc(id)}`, { cookie });
    expect(ok.status).toBe(200);
    expect(ok.body.object.id).toBe(id);
    const tooLong = await request(s!, "GET", `/connections/${a}/objects/${enc(`${id}y`)}`, { cookie });
    expect(tooLong.status).toBe(400);
    // an encoded id longer than the default router limit (100) in the raw path
    const encoded = await request(s!, "GET", `/connections/${a}/objects/${enc(`table:public.${"é".repeat(300)}`)}`, { cookie });
    expect(encoded.status).toBe(404);
    expect(encoded.body.message).toMatch(/Schema object/);
  });
});
