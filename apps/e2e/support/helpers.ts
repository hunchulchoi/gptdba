import { expect, request as pwRequest, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import path from "node:path";
import { RUN_DIR, WEB_ORIGIN, readState, type E2eState } from "./env";

export type UserKey = keyof E2eState["users"];
export const state = (): E2eState => readState();
export const storageOf = (user: UserKey): string => path.join(RUN_DIR, `storage-${user}.json`);
export const API = "/api/v1";

/** An API client that is signed in as `user`, through the same proxy and cookie the browser uses. */
export async function apiAs(user: UserKey): Promise<APIRequestContext> {
  return pwRequest.newContext({ baseURL: WEB_ORIGIN, storageState: storageOf(user), extraHTTPHeaders: { Origin: WEB_ORIGIN } });
}

export interface ObjectRow {
  id: string;
  name: string;
  kind: string;
  schemaId: string;
  schemaName: string;
}

export async function objectsOf(api: APIRequestContext, cid: string, kind?: string): Promise<ObjectRow[]> {
  const res = await api.get(`${API}/connections/${cid}/objects?${kind ? `kind=${kind}&` : ""}limit=1000`);
  expect(res.status()).toBe(200);
  return ((await res.json()) as { objects: ObjectRow[] }).objects;
}

export async function objectNamed(api: APIRequestContext, cid: string, kind: string, name: string): Promise<ObjectRow> {
  const found = (await objectsOf(api, cid, kind)).find((o) => o.name === name);
  if (!found) {
    throw new Error(`${kind} ${name} not found in ${cid}`);
  }
  return found;
}

export const enc = encodeURIComponent;
export const objectPath = (cid: string, oid: string, query = ""): string => `/c/${enc(cid)}/o/${enc(oid)}${query}`;

/**
 * Types a secret without it appearing in Playwright's call log (`fill("<value>")` is printed in error messages, the
 * HTML report and error-context files). Sets the value through the DOM and fires the events React listens to.
 */
export async function fillSecret(locator: Locator, value: string): Promise<void> {
  await locator.evaluate((el, v) => {
    const input = el as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, v);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  }, value);
}

/** Signs in through the login form (for specs that start without a stored session). */
export async function loginViaForm(page: Page, user: UserKey, next?: string): Promise<void> {
  const creds = state().users[user];
  await page.goto(next ? `/login?next=${enc(next)}` : "/login");
  await page.getByLabel("아이디").fill(creds.login);
  await fillSecret(page.getByLabel("비밀번호"), creds.password);
  await page.getByRole("button", { name: "로그인", exact: true }).click();
}

/** Waits until the ERD canvas has laid out all nodes and React Flow rendered them. */
export async function erdReady(page: Page, minNodes = 1): Promise<void> {
  await expect(page.getByTestId("erd-canvas")).toBeVisible();
  await expect(page.getByText("배치 중…")).toHaveCount(0);
  // All nodes are rendered and React Flow measured them (unmeasured nodes are hidden), judged in one DOM read.
  await expect
    .poll(
      async () =>
        page.locator(".react-flow__node").evaluateAll((els, min) => els.length >= min && els.every((el) => getComputedStyle(el).visibility !== "hidden"), minNodes),
      { timeout: 20_000, message: `${minNodes} measured ERD nodes` },
    )
    .toBe(true);
}

export interface ErdSnapshot {
  /** node name -> top-left of its card in FLOW coordinates (independent of pan/zoom), rounded to whole units */
  nodes: Record<string, { x: number; y: number }>;
  edges: number;
  /** names of nodes React Flow marks selected */
  selected: string[];
  zoom: number;
}

interface RawErd {
  nodes: { name: string; x: number; y: number; w: number; h: number; selected: boolean }[];
  edges: number;
  canvas: { x: number; y: number };
  viewport: { x: number; y: number; zoom: number };
}

/**
 * One atomic DOM read of the whole canvas. Reading node by node over several round trips can straddle a re-render
 * (tab switch), and a locator that lost its node would wait for the full action timeout.
 */
async function readRaw(page: Page): Promise<RawErd> {
  let last: unknown;
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      return await readRawOnce(page);
    } catch (error) {
      last = error; // the canvas is being replaced (tab switch): look again
      await page.waitForTimeout(150);
    }
  }
  throw last;
}

async function readRawOnce(page: Page): Promise<RawErd> {
  return page.evaluate(() => {
    const canvas = document.querySelector(".react-flow")!.getBoundingClientRect();
    const transform = (document.querySelector(".react-flow__viewport") as HTMLElement).style.transform;
    const m = /translate\((-?[\d.]+)px,\s*(-?[\d.]+)px\)\s*scale\((-?[\d.]+)\)/.exec(transform);
    if (!m) throw new Error(`viewport transform ${transform}`);
    const nodes = [...document.querySelectorAll(".react-flow__node")].map((el) => {
      const box = el.getBoundingClientRect();
      return {
        name: (el.querySelector(".erd-node-name")?.textContent ?? "").trim(),
        x: box.x,
        y: box.y,
        w: box.width,
        h: box.height,
        selected: el.classList.contains("selected"),
      };
    });
    return { nodes, edges: document.querySelectorAll(".react-flow__edge").length, canvas: { x: canvas.x, y: canvas.y }, viewport: { x: Number(m[1]), y: Number(m[2]), zoom: Number(m[3]) } };
  });
}

export async function erdSnapshot(page: Page): Promise<ErdSnapshot> {
  const raw = await readRaw(page);
  const nodes: ErdSnapshot["nodes"] = {};
  for (const n of raw.nodes) {
    nodes[n.name] = { x: Math.round((n.x - raw.canvas.x - raw.viewport.x) / raw.viewport.zoom), y: Math.round((n.y - raw.canvas.y - raw.viewport.y) / raw.viewport.zoom) };
  }
  return { nodes, edges: raw.edges, selected: raw.nodes.filter((n) => n.selected).map((n) => n.name).sort(), zoom: raw.viewport.zoom };
}

/** Drags a node card by its header; `dx`/`dy` are screen pixels. */
export async function dragNode(page: Page, name: string, dx: number, dy: number): Promise<void> {
  const head = page.locator(".react-flow__node", { has: page.locator(".erd-node-name", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) }).locator(".erd-card-head");
  const box = (await head.boundingBox())!;
  const x = box.x + 12;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y + dy / 2, { steps: 6 });
  await page.mouse.move(x + dx, y + dy, { steps: 6 });
  await page.mouse.up();
}

export async function clickNode(page: Page, name: string): Promise<void> {
  const card = page.locator(".react-flow__node", { has: page.locator(".erd-node-name", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
  await card.locator(".erd-card-head").click({ position: { x: 12, y: 8 } });
}

/** No two node cards overlap (a layout bug the issue calls out for depth changes). */
export async function expectNoOverlap(page: Page): Promise<void> {
  const boxes = (await readRaw(page)).nodes;
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i]!;
      const b = boxes[j]!;
      const overlap = a.x < b.x + b.w - 1 && b.x < a.x + a.w - 1 && a.y < b.y + b.h - 1 && b.y < a.y + a.h - 1;
      expect(overlap, `${a.name} overlaps ${b.name}`).toBe(false);
    }
  }
}

export const nodeNames = async (page: Page): Promise<string[]> => (await readRaw(page)).nodes.map((n) => n.name).sort();

/** Polls the collection list until the newest run is finished; returns its status. */
export async function waitCollectionDone(api: APIRequestContext, cid: string, timeoutMs = 120_000): Promise<{ status: string; errorCode?: string; errorMessage?: string; counts?: { objects: number } }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const list = (await (await api.get(`${API}/connections/${cid}/collections?limit=1`)).json()) as { collections: { id: string; status: string }[] };
    const latest = list.collections[0];
    if (latest && (latest.status === "succeeded" || latest.status === "failed")) {
      return (await (await api.get(`${API}/connections/${cid}/collections/${latest.id}`)).json()) as never;
    }
    if (Date.now() > deadline) {
      throw new Error("collection did not finish in time");
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
}
