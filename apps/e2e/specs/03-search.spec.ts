import { expect, test, type Page } from "@playwright/test";
import { API, apiAs, enc, objectsOf, state, storageOf } from "../support/helpers";

test.use({ storageState: storageOf("admin") });

const hits = (page: Page) => page.getByRole("list", { name: "검색 결과" }).getByRole("listitem").filter({ has: page.locator(".badge-exact, .badge-partial, .badge-semantic") });
const hitNames = async (page: Page) => (await page.getByRole("list", { name: "검색 결과" }).locator("> li > div:first-child > a").allInnerTexts()).map((t) => t.trim());
const searchUrl = (cid: string, q: string, extra = "") => `/c/${cid}/search?q=${enc(q)}${extra}`;

test.describe("string search", () => {
  test("exact identifier match comes first and says why", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(searchUrl(maria.id, "customers"));
    await expect(page.getByRole("heading", { name: '"customers" 검색' })).toBeVisible();
    await expect.poll(() => hitNames(page)).toContain("customers");
    const names = await hitNames(page);
    expect(names[0]).toBe("customers");
    const first = page.getByRole("list", { name: "검색 결과" }).locator("> li").first();
    await expect(first.locator(".badge-exact")).toHaveText("정확 일치");
    await expect(first.getByText("테이블", { exact: true })).toBeVisible();
  });

  test("objects whose names differ only by case stay distinct", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(searchUrl(maria.id, "orders"));
    await expect.poll(() => hitNames(page)).toEqual(expect.arrayContaining(["orders", "Orders"]));
    const links = await page.getByRole("list", { name: "검색 결과" }).locator("> li > div:first-child > a").evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).getAttribute("href")));
    expect(new Set(links).size).toBe(links.length);
  });

  test("partial match, kind filter chips and the URL that carries them", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(searchUrl(maria.id, "ustom"));
    await expect.poll(() => hitNames(page)).toEqual(expect.arrayContaining(["customers", "customer_orders"]));
    await expect(page.locator(".badge-exact")).toHaveCount(0);
    await page.getByRole("group", { name: "종류 필터" }).getByRole("button", { name: "뷰" }).click();
    await expect(page).toHaveURL(/kind=view/);
    await expect.poll(() => hitNames(page)).toEqual(["customer_orders"]);
    await page.reload();
    await expect(page.getByRole("button", { name: "뷰", pressed: true })).toBeVisible();
    await expect.poll(() => hitNames(page)).toEqual(["customer_orders"]);
    await page.goBack();
    await expect(page).not.toHaveURL(/kind=view/);
    await expect.poll(() => hitNames(page)).toEqual(expect.arrayContaining(["customers"]));
  });

  test("header search box and the / shortcut", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(`/c/${maria.id}`);
    await page.getByRole("heading", { name: maria.name }).click();
    await page.keyboard.press("/");
    await expect(page.getByRole("searchbox", { name: "객체 검색" })).toBeFocused();
    await page.keyboard.type("audit_");
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(/search\?q=audit_/);
    await expect.poll(() => hitNames(page)).toEqual(["audit_log"]);
    // A result opens the object.
    await page.getByRole("list", { name: "검색 결과" }).getByRole("link", { name: "audit_log" }).click();
    await expect(page.getByRole("heading", { name: "audit_log", level: 1 })).toBeVisible();
  });

  test("short and empty queries have their own messages", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(searchUrl(maria.id, "a"));
    await expect(page.getByText("검색어를 2자 이상 입력하세요")).toBeVisible();
    await page.goto(searchUrl(maria.id, "zzzz_no_such_object_qq"));
    await expect(page.getByText("검색 결과가 없습니다")).toBeVisible();
  });
});

test.describe("connection isolation of search", () => {
  test("results only come from the connection in the URL, in both directions", async ({ page }) => {
    const { maria, pg } = state().connections;
    const api = await apiAs("admin");
    const mariaNames = new Set((await objectsOf(api, maria.id)).map((o) => o.name));
    const pgObjects = await objectsOf(api, pg.id);
    const pgOnly = pgObjects.find((o) => o.kind === "table" && !mariaNames.has(o.name))!;
    expect(pgOnly).toBeTruthy();

    // A name that exists in the PostgreSQL connection is not found in MariaDB…
    await page.goto(searchUrl(maria.id, pgOnly.name));
    await expect(page.getByText("검색 결과가 없습니다")).toBeVisible();
    // …and is found, with links that stay inside the PostgreSQL connection, in its own.
    await page.goto(searchUrl(pg.id, pgOnly.name));
    await expect.poll(() => hitNames(page)).toContain(pgOnly.name);
    const hrefs = await page.getByRole("list", { name: "검색 결과" }).getByRole("link").evaluateAll((as) => as.map((a) => (a as HTMLAnchorElement).getAttribute("href")));
    expect(hrefs.length).toBeGreaterThan(0);
    for (const href of hrefs) expect(href).toContain(`/c/${pg.id}/`);
    // The MariaDB fixture tables are not in pos_scm.
    await page.goto(searchUrl(pg.id, "customers"));
    await expect(page.getByRole("heading", { name: '"customers" 검색' })).toBeVisible();
    await expect(page.getByText("불러오는 중…")).toHaveCount(0);
    const names = await hitNames(page);
    for (const foreign of ["audit_log", "OrderItems", "Order Notes", "order_seq"]) expect(names).not.toContain(foreign);
    // The API agrees, so the UI is not just hiding hits.
    for (const probe of ["audit_log", "OrderItems", "Order Notes", "order_seq", "refresh_stats"]) {
      const res = await api.get(`${API}/connections/${pg.id}/search?q=${enc(probe)}`);
      const found = ((await res.json()) as { hits: { object: { name: string } }[] }).hits.map((h) => h.object.name);
      expect(found, `search for ${probe} in pos_scm`).not.toContain(probe);
    }
    await api.dispose();
  });

  test("the search endpoint of a connection without a grant is not found, with or without semantic", async () => {
    const { maria } = state().connections;
    const stranger = await apiAs("stranger");
    for (const extra of ["", "&semantic=1", "&semantic=0"]) {
      const res = await stranger.get(`${API}/connections/${maria.id}/search?q=customers${extra}`);
      expect(res.status()).toBe(404);
    }
    await stranger.dispose();
  });
});

test.describe("semantic search (fake embedding provider, no network)", () => {
  test.describe.configure({ mode: "serial" });
  test("off by default: the switch is hidden and a meaning-only query finds nothing; admins get a link to enable", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(searchUrl(maria.id, "구매자"));
    await expect(page.getByText("검색 결과가 없습니다")).toBeVisible();
    await expect(page.getByRole("switch", { name: "의미 검색 포함" })).toHaveCount(0);
    await expect(page.getByRole("link", { name: "의미 검색 켜기" })).toBeVisible();
  });

  test("an admin turns it on after reading what is sent; documents get embedded", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(`/c/${maria.id}/settings?tab=semantic`);
    await expect(page.getByRole("heading", { name: "꺼짐" })).toBeVisible();
    await page.getByRole("button", { name: "의미 검색 켜기" }).click();
    const dialog = page.getByRole("dialog", { name: "의미 검색을 켜시겠습니까?" });
    await expect(dialog.getByText("행 데이터")).toBeVisible();
    await expect(dialog.getByText("접속 정보·비밀번호")).toBeVisible();
    await expect(dialog.getByText(/모델: fake:bag-of-words/)).toBeVisible();
    await dialog.getByRole("button", { name: "보내는 데이터를 확인했으며 켭니다" }).click();
    await expect(page.getByRole("heading", { name: "켜짐" })).toBeVisible();
    await expect(page.getByText(/승인: /)).toBeVisible();

    const api = await apiAs("admin");
    await expect
      .poll(async () => {
        const status = (await (await api.get(`${API}/connections/${maria.id}/semantic`)).json()) as { counts: { documents: number; ready: number; pending: number; failed: number } };
        return status.counts.documents > 0 && status.counts.ready === status.counts.documents && status.counts.failed === 0;
      }, { timeout: 60_000, intervals: [500] })
      .toBe(true);
    await api.dispose();
    await page.reload();
    await expect(page.getByRole("progressbar", { name: "진행 현황" })).toHaveAttribute("aria-valuenow", "100");
  });

  test("a meaning query finds the table, the identifier search is unchanged, and the switch turns it off and on", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(searchUrl(maria.id, "구매자"));
    await expect(page.getByRole("switch", { name: "의미 검색 포함" })).toBeChecked();
    await expect.poll(() => hitNames(page)).toContain("customers");
    const row = page.getByRole("list", { name: "검색 결과" }).locator("> li", { hasText: "customers" }).first();
    await expect(row.locator(".badge-semantic")).toHaveText("관련 항목");

    // Exact identifiers stay first even with the semantic part on.
    await page.goto(searchUrl(maria.id, "customers"));
    await expect.poll(async () => (await hitNames(page))[0]).toBe("customers");
    await expect(page.getByRole("list", { name: "검색 결과" }).locator("> li").first().locator(".badge-exact")).toHaveText("정확 일치");

    // Switch off: URL gets semantic=0 and the meaning-only hit disappears; a reload keeps it.
    await page.goto(searchUrl(maria.id, "구매자"));
    await page.getByRole("switch", { name: "의미 검색 포함" }).click(); // controlled input: the URL, not the click, flips it
    await expect(page).toHaveURL(/semantic=0/);
    await expect(page.getByText("검색 결과가 없습니다")).toBeVisible();
    await page.reload();
    await expect(page.getByRole("switch", { name: "의미 검색 포함" })).not.toBeChecked();
    await expect(page.getByText("검색 결과가 없습니다")).toBeVisible();
    // The URL alone decides, whatever the remembered preference.
    await page.goto(searchUrl(maria.id, "구매자", "&semantic=1"));
    await expect.poll(() => hitNames(page)).toContain("customers");
    await page.goto(searchUrl(maria.id, "구매자", "&semantic=0"));
    await expect(page.getByText("검색 결과가 없습니다")).toBeVisible();
    // Back to the default for the specs that follow.
    await page.getByRole("switch", { name: "의미 검색 포함" }).click();
    await expect(page).toHaveURL(/semantic=1/);
    await expect.poll(() => hitNames(page)).toContain("customers");
  });

  test("isolation: it is per connection and per grant", async ({ page }) => {
    const { maria, pg } = state().connections;
    // pos_scm never enabled it: the meaning query finds nothing there and there is no switch.
    await page.goto(searchUrl(pg.id, "구매자"));
    await expect(page.getByText("검색 결과가 없습니다")).toBeVisible();
    await expect(page.getByRole("switch", { name: "의미 검색 포함" })).toHaveCount(0);
    const stranger = await apiAs("stranger");
    expect((await stranger.get(`${API}/connections/${maria.id}/semantic`)).status()).toBe(404);
    const reader = await apiAs("reader");
    const hitsRes = await reader.get(`${API}/connections/${maria.id}/search?q=${enc("구매자")}`);
    expect(((await hitsRes.json()) as { hits: { object: { name: string } }[] }).hits.map((h) => h.object.name)).toContain("customers");
    // A reader cannot read the admin-only settings of the feature through the API either.
    expect((await reader.put(`${API}/connections/${maria.id}/semantic`, { data: { enabled: false } })).status()).toBe(403);
    await stranger.dispose();
    await reader.dispose();
  });

  test("turning it off stops it at once and removes the vectors; string search keeps working", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(`/c/${maria.id}/settings?tab=semantic`);
    await page.getByRole("button", { name: "의미 검색 끄기" }).click();
    await page.getByRole("dialog", { name: "의미 검색을 끄시겠습니까?" }).getByRole("button", { name: "끄고 벡터 삭제" }).click();
    await expect(page.getByRole("heading", { name: "꺼짐" })).toBeVisible();
    const api = await apiAs("admin");
    const status = (await (await api.get(`${API}/connections/${maria.id}/semantic`)).json()) as { enabled: boolean; counts: { ready: number } };
    expect(status.enabled).toBe(false);
    expect(status.counts.ready).toBe(0);
    await page.goto(searchUrl(maria.id, "구매자"));
    await expect(page.getByText("검색 결과가 없습니다")).toBeVisible();
    await page.goto(searchUrl(maria.id, "customers"));
    await expect.poll(() => hitNames(page)).toContain("customers");
    await api.dispose();
  });
});
