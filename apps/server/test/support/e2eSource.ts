import { expect } from "vitest";
import { Stack, request } from "./authStack";
import { until } from "./fakeAdapter";

export interface SourceUrl {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  ssl: boolean;
}

/** Parses postgres:// or mariadb:// URLs of the test environment. Never log the result. */
export function parseSourceUrl(url: string, defaultPort: number): SourceUrl {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || defaultPort),
    database: decodeURIComponent(parsed.pathname.slice(1)),
    username: decodeURIComponent(parsed.username),
    password: decodeURIComponent(parsed.password),
    ssl: parsed.searchParams.get("sslmode") === "require",
  };
}

/** Creates a connection through the API (password included, write-only) and returns its id. */
export async function createConnectionVia(stack: Stack, cookie: string, adapterId: string, name: string, source: SourceUrl): Promise<string> {
  const res = await request(stack, "POST", "/connections", {
    cookie,
    body: { name, adapterId, host: source.host, port: source.port, databaseName: source.database, username: source.username, password: source.password, options: source.ssl ? { ssl: true } : {} },
  });
  expect(res.status).toBe(201);
  expect(res.body.hasPassword).toBe(true);
  expect(res.raw).not.toContain(source.password);
  return res.body.id as string;
}

/** Starts a collection and waits for its end. Retries once when the shared test database changed under the catalog queries. */
export async function collectAndWait(stack: Stack, cookie: string, cid: string, attempts = 3): Promise<{ id: string; detail: any }> {
  let detail: any;
  let id = "";
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const started = await request(stack, "POST", `/connections/${cid}/collections`, { cookie });
    expect(started.status).toBe(202);
    id = started.body.collectionId;
    await until(async () => {
      detail = (await request(stack, "GET", `/connections/${cid}/collections/${id}`, { cookie })).body;
      return detail.status === "succeeded" || detail.status === "failed";
    }, 120_000);
    if (detail.status === "succeeded") {
      break;
    }
  }
  return { id, detail };
}
