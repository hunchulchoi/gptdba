import { expect, test, type Page } from "@playwright/test";
import { API, apiAs, enc, objectPath, state, storageOf } from "../support/helpers";

// GPTWEB-33: AI classification (PostgreSQL pos_scm, read-only source) with the test-only fake classifier
// (GPTDBA_CLASSIFICATION_PROVIDER=fake; keyword rules, no network).
test.use({ storageState: storageOf("admin") });
test.describe.configure({ mode: "serial" });

const MANUAL_TAG = "e2e수동태그";
const EDITED_TAG = "e2e수정태그";

interface Picked {
  id: string;
  name: string;
  business: string;
}
let accept: Picked | undefined;
let modify: Picked | undefined;
let reject: Picked | undefined;

const card = (page: Page) => page.getByRole("region", { name: "AI 추천" });
const tagsOf = (page: Page) => page.getByRole("term").filter({ hasText: /^태그$/ }).locator("xpath=following-sibling::dd[1]");

async function recommended(): Promise<Picked[]> {
  const { pg } = state().connections;
  const api = await apiAs("admin");
  try {
    const res = await api.get(`${API}/connections/${pg.id}/classifications?status=recommended&limit=200`);
    expect(res.status()).toBe(200);
    const body = (await res.json()) as { items: { objectId: string; object: { name: string; kind: string }; recommendation?: { business: string | null; classifiedAt: string | null }; decision?: unknown }[] };
    return body.items
      .filter((i) => i.recommendation?.business && i.recommendation.classifiedAt && !i.decision)
      .map((i) => ({ id: i.objectId, name: i.object.name, business: i.recommendation!.business! }));
  } finally {
    await api.dispose();
  }
}

test("admin enables AI classification at stage 1 after reading what is sent", async ({ page }) => {
  const { pg } = state().connections;
  await page.goto(`/c/${enc(pg.id)}/settings?tab=classification`);
  await expect(page.getByRole("heading", { name: "꺼짐", level: 2 })).toBeVisible();
  await page.getByRole("radio", { name: /^1 메타데이터만/ }).click();
  await page.getByRole("button", { name: "AI 분류 켜기" }).click();

  const dialog = page.getByRole("dialog", { name: "AI 분류를 켜시겠습니까?" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("외부로 보내는 것")).toBeVisible();
  await expect(dialog.getByText("열 이름·타입·주석, 기본키·외래키·가상 FK")).toBeVisible();
  await expect(dialog.getByText("보내지 않는 것")).toBeVisible();
  await expect(dialog.getByText("행 데이터·미리보기")).toBeVisible();
  await expect(dialog.getByText("보내는 곳: classification.fake")).toBeVisible();
  await expect(dialog.getByText("모델: fake-classifier")).toBeVisible();
  // Stage 1 only: nothing about dependencies or source.
  await expect(dialog.getByText("정제한 소스 근거")).toHaveCount(0);
  await dialog.getByRole("button", { name: "보내는 데이터를 확인했으며 켭니다" }).click();

  await expect(page.getByRole("heading", { name: "켜짐", level: 2 })).toBeVisible();
  await expect(page.getByText(/^승인: E2E admin/)).toBeVisible();
  await expect(page.getByRole("progressbar", { name: "진행 현황" })).toBeVisible();
});

test("the worker classifies and the AI 분류 list shows rows with statuses", async ({ page }) => {
  const { pg } = state().connections;
  await expect.poll(async () => (await recommended()).length, { timeout: 90_000, intervals: [1000, 2000, 3000] }).toBeGreaterThanOrEqual(3);
  const picks = await recommended();
  const businesses = [...new Set(picks.map((p) => p.business))];
  // Spread the three scenarios across objects (distinct objects; prefer distinct businesses when available).
  const chosen: Picked[] = [];
  for (const p of picks) if (!chosen.some((c) => c.business === p.business)) chosen.push(p);
  for (const p of picks) if (chosen.length < 3 && !chosen.includes(p)) chosen.push(p);
  [accept, modify, reject] = chosen as [Picked, Picked, Picked];
  expect(businesses.length).toBeGreaterThan(0);

  await page.goto(`/c/${enc(pg.id)}`);
  await page.getByRole("link", { name: "AI 분류", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/c/${enc(pg.id)}/classification`));
  await expect(page.getByRole("heading", { name: "AI 분류", level: 1 })).toBeVisible();
  const row = page.getByRole("row").filter({ has: page.getByRole("link", { name: new RegExp(`\\.${accept!.name}$`) }) });
  await expect(row).toBeVisible();
  await expect(row.getByText("추천", { exact: true })).toBeVisible();
  await expect(row).toContainText(accept!.business);
  // Status filter via URL-backed select.
  await page.getByLabel("상태 필터").selectOption("recommended");
  await expect(page).toHaveURL(/status=recommended/);
  await expect(row).toBeVisible();
});

test("accept adds 업무/역할 tags to the overlay and keeps a manual tag", async ({ page }) => {
  const { pg } = state().connections;
  const target = accept!;
  await page.goto(objectPath(pg.id, target.id));
  await expect(page.getByRole("heading", { name: target.name, level: 1 })).toBeVisible();
  // A manual tag first.
  await page.getByRole("button", { name: "편집" }).click();
  await page.getByLabel("태그 추가").fill(MANUAL_TAG);
  await page.getByRole("button", { name: "추가", exact: true }).click();
  await page.getByRole("button", { name: "저장", exact: true }).click();
  await expect(page.getByRole("button", { name: "편집" })).toBeVisible();
  await expect(tagsOf(page).getByRole("link", { name: MANUAL_TAG })).toBeVisible();

  const c = card(page);
  await expect(c).toBeVisible();
  await expect(c.getByText("추천", { exact: true }).first()).toBeVisible();
  await expect(c).toContainText("fake-classifier");
  await c.getByRole("button", { name: "수락", exact: true }).click();
  await expect(c.getByRole("group", { name: "확정" })).toContainText("수락됨");

  await expect(tagsOf(page).getByRole("link", { name: `업무:${target.business}` })).toBeVisible();
  await expect(tagsOf(page).getByRole("link", { name: /^역할:/ })).toBeVisible();
  await expect(tagsOf(page).getByRole("link", { name: MANUAL_TAG })).toBeVisible();
  // Stored, not just on screen.
  await page.reload();
  await expect(tagsOf(page).getByRole("link", { name: `업무:${target.business}` })).toBeVisible();
  await expect(tagsOf(page).getByRole("link", { name: MANUAL_TAG })).toBeVisible();
});

test("modify-and-accept uses the edited tag; reject adds no tags", async ({ page }) => {
  const { pg } = state().connections;
  const m = modify!;
  await page.goto(objectPath(pg.id, m.id));
  const c = card(page);
  await c.getByRole("button", { name: "수정 후 수락", exact: true }).click();
  await c.getByLabel(/^태그 \(쉼표로 구분\)/).fill(EDITED_TAG);
  await c.getByRole("button", { name: "수정 내용으로 수락" }).click();
  await expect(c.getByRole("group", { name: "확정" })).toContainText("수정 후 수락");
  await expect(tagsOf(page).getByRole("link", { name: EDITED_TAG })).toBeVisible();
  await expect(tagsOf(page).getByRole("link", { name: `업무:${m.business}` })).toBeVisible();

  const r = reject!;
  await page.goto(objectPath(pg.id, r.id));
  await card(page).getByRole("button", { name: "거절", exact: true }).click();
  await expect(card(page).getByRole("group", { name: "확정" })).toContainText("거절");
  await expect(page.getByRole("link", { name: new RegExp("^(업무|역할):") })).toHaveCount(0);
  await page.reload();
  await expect(card(page).getByRole("group", { name: "확정" })).toContainText("거절");
  await expect(page.getByRole("link", { name: new RegExp("^(업무|역할):") })).toHaveCount(0);
  await expect(card(page).getByRole("button", { name: "수락", exact: true })).toBeVisible();
});

test.describe("read-only viewer", () => {
  test.use({ storageState: storageOf("reader") });
  test("reader sees the card without action buttons", async ({ page }) => {
    const { pg } = state().connections;
    await page.goto(objectPath(pg.id, accept!.id));
    const c = card(page);
    await expect(c).toBeVisible();
    await expect(c.getByRole("group", { name: "확정" })).toContainText("수락됨");
    await expect(c.getByRole("button")).toHaveCount(0);
    await page.goto(objectPath(pg.id, reject!.id));
    await expect(card(page)).toBeVisible();
    await expect(card(page).getByRole("button")).toHaveCount(0);
  });
});

test("admin sees what was spent and can pause and resume sending (GPTWEB-34)", async ({ page }) => {
  const { pg } = state().connections;
  await page.goto(`/c/${enc(pg.id)}/settings?tab=classification`);
  const usage = page.getByRole("region", { name: "AI 사용량" });
  await expect(usage).toBeVisible();
  await expect(usage.getByText("실제 입력 토큰").first()).toBeVisible();
  await expect(usage.getByText("예상 입력 토큰").first()).toBeVisible();
  await expect(usage.getByText("캐시 적중률").first()).toBeVisible();
  // The fake provider reports usage, so the request counter is above zero; prices are not configured, so no cost.
  await expect(usage.getByText("단가가 설정되지 않아 비용은 계산하지 않습니다", { exact: false })).toBeVisible();

  await page.getByRole("button", { name: "일시 중지" }).click();
  await expect(page.getByText(/^일시 중지됨/)).toBeVisible();
  await expect(page.getByRole("button", { name: "다시 시작" })).toBeVisible();
  await expect(page.getByRole("button", { name: "일시 중지" })).toHaveCount(0);
  await page.reload();
  await expect(page.getByText(/^일시 중지됨/)).toBeVisible();

  await page.getByRole("button", { name: "다시 시작" }).click();
  await expect(page.getByRole("button", { name: "일시 중지" })).toBeVisible();
  await expect(page.getByText(/^일시 중지됨/)).toHaveCount(0);
});

test("disabling shows 꺼짐 on the card with no buttons, keeping accepted tags", async ({ page }) => {
  const { pg } = state().connections;
  await page.goto(`/c/${enc(pg.id)}/settings?tab=classification`);
  await page.getByRole("button", { name: "AI 분류 끄기" }).click();
  await page.getByRole("dialog", { name: "AI 분류를 끄시겠습니까?" }).getByRole("button", { name: "끕니다" }).click();
  await expect(page.getByRole("heading", { name: "꺼짐", level: 2 })).toBeVisible();

  await page.goto(objectPath(pg.id, accept!.id));
  const c = card(page);
  await expect(c).toBeVisible();
  await expect(c.getByText("꺼짐", { exact: true })).toBeVisible();
  await expect(c.getByRole("button")).toHaveCount(0);
  await expect(tagsOf(page).getByRole("link", { name: `업무:${accept!.business}` })).toBeVisible();
});
