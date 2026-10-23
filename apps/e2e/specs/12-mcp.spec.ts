import { expect, test } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { WEB_ORIGIN } from "../support/env";
import { apiAs, objectNamed, state, storageOf } from "../support/helpers";

// GPTWEB-26: personal API token created in the account screen, used over MCP and REST, then revoked in the UI.
test.use({ storageState: storageOf("editor") });
test.describe.configure({ mode: "serial" });

const TOKEN_NAME = "e2e-mcp";
const TOOLS = ["list_connections", "list_schemas", "search_objects", "list_objects", "get_object", "get_relationships", "get_dependencies", "get_ddl", "get_schema_changes"];

let secret = "";

const mcpUrl = () => new URL(`${state().apiBase}/mcp`);

async function connect(token: string): Promise<Client> {
  const client = new Client({ name: "e2e", version: "0.0.1" });
  await client.connect(new StreamableHTTPClientTransport(mcpUrl(), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return client;
}

/** The parsed JSON payload of a tool result (the server returns structured JSON as text). */
async function call(client: Client, name: string, args: Record<string, unknown>): Promise<{ text: string; json: any }> {
  const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; structuredContent?: unknown; content: { type: string; text?: string }[] };
  expect(res.isError, `${name} must not be an error`).toBeFalsy();
  const text = res.content.map((c) => c.text ?? "").join("\n");
  return { text: text + JSON.stringify(res.structuredContent ?? null), json: res.structuredContent ?? JSON.parse(text) };
}

test("account screen: create a token, read the secret from the one-time dialog, close it and it is gone", async ({ page }) => {
  await page.goto("/account");
  await expect(page.getByRole("heading", { name: "API 토큰" })).toBeVisible();
  await page.getByLabel("토큰 이름").fill(TOKEN_NAME);
  await page.getByLabel("기간").selectOption({ label: "90일" });
  await page.getByRole("button", { name: "토큰 만들기" }).click();

  const dialog = page.getByRole("dialog", { name: "새 API 토큰" });
  await expect(dialog).toBeVisible();
  secret = ((await dialog.locator("pre").textContent()) ?? "").trim();
  expect(secret).toMatch(/^gptdba_pat_[A-Za-z0-9_-]{20,}$/);
  await dialog.getByRole("button", { name: "닫기" }).click();
  await expect(dialog).toHaveCount(0);

  expect(await page.content()).not.toContain(secret);
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage, location.href]))).not.toContain(secret);
  await page.reload();
  expect(await page.content()).not.toContain(secret);
  const row = page.getByRole("row", { name: new RegExp(TOKEN_NAME) });
  await expect(row).toContainText("사용 중");
  await expect(row).toContainText("사용 안 함");
});

test("MCP over Streamable HTTP with the bearer token: tools, connections, search, object columns, no passwords", async () => {
  expect(secret).not.toBe("");
  const { maria } = state().connections;
  const passwords = [state().maria.password, state().pg.password].filter(Boolean);
  expect(passwords.length).toBeGreaterThan(0);
  const client = await connect(secret);
  const seen: string[] = [];
  try {
    const tools = await client.listTools();
    expect(tools.tools.map((t) => t.name).sort()).toEqual([...TOOLS].sort());
    seen.push(JSON.stringify(tools));

    const conns = await call(client, "list_connections", {});
    seen.push(conns.text);
    const list = conns.json.connections as { id: string; name: string }[];
    expect(list.map((c) => c.id)).toContain(maria.id);
    expect(list.find((c) => c.id === maria.id)?.name).toBe(maria.name);

    const found = await call(client, "search_objects", { connectionId: maria.id, query: "customers" });
    seen.push(found.text);
    const hits = found.json.hits as { object: { id: string; name: string } }[];
    const customers = hits.map((h) => h.object).find((o) => o.name === "customers");
    expect(customers, `customers among ${found.text.slice(0, 300)}`).toBeDefined();

    const detail = await call(client, "get_object", { connectionId: maria.id, objectId: customers!.id });
    seen.push(detail.text);
    const columns = (detail.json.columns as { name: string }[]).map((c) => c.name);
    expect(columns).toEqual(expect.arrayContaining(["id", "name", "email"]));
  } finally {
    await client.close();
  }
  for (const chunk of seen) {
    for (const password of passwords) expect(chunk.includes(password), "a source-database password leaked into an MCP result").toBe(false);
  }
});

test("REST with the bearer: a read route is 200, preview and writes are 403 TOKEN_SCOPE", async () => {
  const { maria } = state().connections;
  const api = await apiAs("editor");
  const customers = await objectNamed(api, maria.id, "table", "customers");
  await api.dispose();

  const headers = { Authorization: `Bearer ${secret}`, Origin: WEB_ORIGIN };
  const base = `${state().apiBase}/api/v1`;
  const read = await fetch(`${base}/connections/${maria.id}/objects?limit=5`, { headers });
  expect(read.status).toBe(200);
  expect(((await read.json()) as { objects: unknown[] }).objects.length).toBeGreaterThan(0);

  const preview = await fetch(`${base}/connections/${maria.id}/objects/${encodeURIComponent(customers.id)}/preview`, { headers });
  expect(preview.status).toBe(403);
  expect(((await preview.json()) as { code?: string }).code).toBe("TOKEN_SCOPE");

  const write = await fetch(`${base}/connections/${maria.id}/collections`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: "{}" });
  expect(write.status).toBe(403);
  expect(((await write.json()) as { code?: string }).code).toBe("TOKEN_SCOPE");
});

test("revoking the token in the UI makes the next MCP call fail with 401", async ({ page }) => {
  await page.goto("/account");
  const row = page.getByRole("row", { name: new RegExp(TOKEN_NAME) });
  await expect(row).toContainText("사용 중");
  await row.getByRole("button", { name: "폐기" }).click();
  const dialog = page.getByRole("dialog", { name: "토큰 폐기" });
  await dialog.getByRole("button", { name: "폐기", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(row).toContainText("폐기");
  await expect(row.getByRole("button", { name: "폐기" })).toHaveCount(0);

  const res = await fetch(mcpUrl(), {
    method: "POST",
    headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(res.status).toBe(401);
  await expect(connect(secret)).rejects.toThrow();
  const rest = await fetch(`${state().apiBase}/api/v1/connections`, { headers: { Authorization: `Bearer ${secret}` } });
  expect(rest.status).toBe(401);
});
