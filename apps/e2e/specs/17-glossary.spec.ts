import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import ExcelJS from "exceljs";
import { API, apiAs, enc, state, storageOf } from "../support/helpers";

// GPTWEB-28: standard glossary (words / domains / terms) -> xlsx import with preview -> naming violations on the
// MariaDB fixture -> exception approve / revoke -> term search -> audit. Everything the spec creates is removed at the end
// (and at the start, so a crashed earlier run cannot leak into this one), which makes it order-independent.
test.use({ storageState: storageOf("admin") });
test.describe.configure({ mode: "serial" });

// Glossary designed against the GPTWEB-22 MariaDB fixture columns:
//   Orders.order_no / OrderItems.order_no  INT          ORDER_NO is a registered term with domain 정수=integer -> compliant
//   Orders.CustomerId                      INT          CUSTOMER is a synonym of CUST                           -> NON_STANDARD_WORD
//   OrderItems.ProductName                 VARCHAR(100) PRODUCT is not a word                                   -> UNKNOWN_WORD
//   Orders.status                          VARCHAR(20)  term 상태=STATUS has domain 상태V10=varchar(10)           -> DOMAIN_MISMATCH
//   OrderItems.qty                         INT          QTY is a word but no term                               -> UNREGISTERED_TERM
const WORDS: string[][] = [
  ["고객", "CUST", "Customer", "고객 단어", "CUSTOMER", "N"],
  ["번호", "NO", "Number", "", "", "Y"],
  ["주문", "ORDER", "Order", "", "", "N"],
  ["식별자", "ID", "Identifier", "", "", "Y"],
  ["상태", "STATUS", "Status", "", "", "Y"],
  ["수량", "QTY", "Quantity", "수량 단어", "", "N"],
];
const DOMAINS: (string | number)[][] = [
  ["정수", "숫자", "integer", "", "", "정수 도메인"],
  ["상태V10", "코드", "varchar", 10, "", "상태 코드"],
];
const TERMS: string[][] = [
  ["주문번호", "ORDER_NO", "주문 번호", "정수", ""],
  ["상태", "STATUS", "상태", "상태V10", ""],
];
const TERM_NAME = "주문번호";
const EDITED_DESCRIPTION = "수량 설명 E2E 수정";
const REASON = "E2E 예외 사유: 레거시 코드값 길이";

async function buildWorkbook(rows: { words: string[][]; domains: (string | number)[][]; terms: string[][] }): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  const add = (name: string, header: string[], data: (string | number)[][]) => {
    const sheet = wb.addWorksheet(name);
    sheet.addRow(header);
    for (const r of data) sheet.addRow(r);
  };
  add("단어", ["한글명", "영문약어", "영문명", "설명", "동의어", "분류어여부"], rows.words);
  add("도메인", ["도메인명", "도메인그룹", "데이터타입", "길이", "소수점", "설명"], rows.domains);
  add("용어", ["한글명", "컬럼명", "구성단어", "도메인명", "설명"], rows.terms);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

interface Glossary {
  words: { id: string; name: string; description?: string; version: number }[];
  domains: { id: string; version: number }[];
  terms: { id: string; version: number }[];
}

const getGlossary = async (api: APIRequestContext): Promise<Glossary> => {
  const res = await api.get(`${API}/glossary`);
  expect(res.status()).toBe(200);
  return (await res.json()) as Glossary;
};

/** Removes every glossary entry through the API (terms first: a word used by a term cannot be deleted). Idempotent. */
async function clearGlossary(): Promise<void> {
  const api = await apiAs("admin");
  try {
    const g = await getGlossary(api);
    for (const [kind, list] of [["terms", g.terms], ["domains", g.domains], ["words", g.words]] as const) {
      for (const item of list) await api.delete(`${API}/glossary/${kind}/${item.id}?expectedVersion=${item.version}`);
    }
  } finally {
    await api.dispose();
  }
}

/** Revokes any naming exception on the connection (idempotent), so a failed run leaves nothing behind. */
async function revokeAllExceptions(cid: string): Promise<void> {
  const api = await apiAs("admin");
  try {
    const res = await api.get(`${API}/connections/${cid}/naming?status=excepted&limit=200`);
    if (!res.ok()) return;
    const body = (await res.json()) as { violations: { columnId: string; rule: string }[] };
    for (const v of body.violations) await api.delete(`${API}/connections/${cid}/naming/exceptions?columnId=${enc(v.columnId)}&rule=${enc(v.rule)}`);
  } finally {
    await api.dispose();
  }
}

test.beforeAll(async () => {
  await revokeAllExceptions(state().connections.maria.id);
  await clearGlossary();
});

test.afterAll(async () => {
  await revokeAllExceptions(state().connections.maria.id);
  await clearGlossary();
});

const violationRow = (page: Page, objectColumn: string) => page.getByRole("row").filter({ has: page.getByRole("link", { name: new RegExp(`\\.${objectColumn.replace(".", "\\.")}$`) }) });
const summaryValue = (page: Page, label: string) => page.getByRole("group", { name: "요약" }).locator("dt", { hasText: new RegExp(`^${label}$`) }).locator("xpath=following-sibling::dd[1]");

test("with an empty glossary the naming page asks for a glossary first", async ({ page }) => {
  const { maria } = state().connections;
  await page.goto(`/c/${maria.id}/naming`);
  await expect(page.getByRole("heading", { name: "명명 규칙", level: 1 })).toBeVisible();
  await expect(page.getByText("용어 사전을 먼저 등록하세요")).toBeVisible();
});

test("the template downloads as an xlsx with the 단어/도메인/용어 sheets", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("link", { name: "용어 사전", exact: true }).click();
  await expect(page.getByRole("heading", { name: "용어 사전", level: 1 })).toBeVisible();
  await expect(page.getByText("등록된 항목이 없습니다")).toBeVisible();

  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "템플릿 받기" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toMatch(/\.xlsx$/);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile((await download.path())!);
  expect(wb.worksheets.map((s) => s.name)).toEqual(expect.arrayContaining(["단어", "도메인", "용어"]));
  expect(wb.getWorksheet("단어")!.getRow(1).getCell(1).text).toBe("한글명");
});

test("import: 미리 보기 shows the counts and writes nothing, 적용 then fills the three tabs", async ({ page }) => {
  await page.goto("/glossary");
  await page.getByRole("button", { name: "가져오기", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "사전 가져오기" });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: "e2e-glossary.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: await buildWorkbook({ words: WORDS, domains: DOMAINS, terms: TERMS }),
  });
  await expect(dialog.getByRole("button", { name: "적용", exact: true })).toBeDisabled(); // not applicable before a preview
  await dialog.getByRole("button", { name: "미리 보기", exact: true }).click();

  const counts = dialog.getByRole("table", { name: "가져오기 결과" });
  const added = counts.getByRole("row", { name: /^추가/ });
  await expect(added.getByRole("cell").nth(0)).toHaveText(String(WORDS.length));
  await expect(added.getByRole("cell").nth(1)).toHaveText(String(DOMAINS.length));
  await expect(added.getByRole("cell").nth(2)).toHaveText(String(TERMS.length));
  await expect(counts.getByRole("row", { name: /^수정/ }).getByRole("cell").nth(0)).toHaveText("0");
  await expect(counts.getByRole("row", { name: /^삭제/ }).getByRole("cell").nth(0)).toHaveText("0");

  const api = await apiAs("admin");
  expect((await getGlossary(api)).words).toHaveLength(0); // dry run wrote nothing
  await api.dispose();

  await dialog.getByRole("button", { name: "적용", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("사전을 가져왔습니다")).toBeVisible();

  await expect(page.getByRole("tab", { name: `단어 (${WORDS.length})` })).toBeVisible();
  const words = page.getByRole("table", { name: "단어" });
  await expect(words.getByRole("row", { name: /고객 CUST Customer CUSTOMER/ })).toBeVisible();
  await expect(words.getByRole("row")).toHaveCount(WORDS.length + 1);

  await page.getByRole("tab", { name: /^도메인 \(/ }).click();
  await expect(page).toHaveURL(/tab=domains/);
  await expect(page.getByRole("table", { name: "도메인" }).getByRole("row", { name: /상태V10.*varchar\(10\)/ })).toBeVisible();

  await page.getByRole("tab", { name: /^용어 \(/ }).click();
  const terms = page.getByRole("table", { name: "용어" });
  await expect(terms.getByRole("row", { name: /주문번호 ORDER_NO 주문 번호 정수/ })).toBeVisible();
  await expect(terms.getByRole("row", { name: /상태 STATUS 상태 상태V10/ })).toBeVisible();

  // The list filter narrows the table.
  await page.getByRole("searchbox", { name: "사전 필터" }).fill("ORDER_NO");
  await expect(terms.getByRole("row")).toHaveCount(2);
  await page.getByRole("searchbox", { name: "사전 필터" }).fill("zzz-none");
  await expect(page.getByText("조건에 맞는 항목이 없습니다")).toBeVisible();
});

test("edit a word's description in the form; the change is stored", async ({ page }) => {
  await page.goto("/glossary");
  await page.getByRole("button", { name: "수정: 수량" }).click();
  const dialog = page.getByRole("dialog", { name: "단어 수정" });
  await dialog.getByLabel("설명").fill(EDITED_DESCRIPTION);
  await dialog.getByRole("button", { name: "저장", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  const api = await apiAs("admin");
  const word = (await getGlossary(api)).words.find((w) => w.name === "수량");
  expect(word?.description).toBe(EDITED_DESCRIPTION);
  expect(word?.version).toBe(2);
  await api.dispose();
});

test("naming page: summary and the expected rule per column; the compliant column has none", async ({ page }) => {
  const { maria } = state().connections;
  await page.goto(`/c/${maria.id}`);
  await page.getByRole("link", { name: "명명 규칙", exact: true }).click();
  await expect(page.getByRole("heading", { name: "명명 규칙", level: 1 })).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`/c/${maria.id}/naming`));
  await expect(summaryValue(page, "검사 열")).not.toHaveText("0");
  await expect(summaryValue(page, "오류")).not.toHaveText("0");
  await expect(summaryValue(page, "경고")).not.toHaveText("0");
  await expect(summaryValue(page, "예외")).toHaveText("0");

  const syn = violationRow(page, "Orders.CustomerId");
  await expect(syn.locator(".badge")).toHaveText("비표준 단어");
  await expect(syn).toContainText('"CUSTOMER"는 비표준 단어입니다');
  await expect(syn.getByRole("cell").last()).toHaveText("CUST");

  const unknown = violationRow(page, "OrderItems.ProductName");
  await expect(unknown.locator(".badge")).toHaveText("미등록 단어");
  await expect(unknown).toContainText('"PRODUCT"는 표준 단어 사전에 없습니다');

  const domain = violationRow(page, "Orders.status");
  await expect(domain.locator(".badge")).toHaveText("도메인 불일치");
  await expect(domain).toContainText("varchar(20)");
  await expect(domain.getByRole("cell").last()).toHaveText("상태V10 = varchar(10)");

  const unregistered = violationRow(page, "OrderItems.qty");
  await expect(unregistered.locator(".badge")).toHaveText("미등록 용어");

  // The compliant columns do not show in any state.
  await page.getByRole("combobox", { name: "상태" }).selectOption("all");
  await expect(violationRow(page, "Orders.CustomerId")).toBeVisible();
  await expect(violationRow(page, "Orders.order_no")).toHaveCount(0);
  await expect(violationRow(page, "OrderItems.order_no")).toHaveCount(0);

  // The rule filter narrows the list and is kept in the URL.
  await page.getByRole("combobox", { name: "규칙" }).selectOption("DOMAIN_MISMATCH");
  await expect(page).toHaveURL(/rule=DOMAIN_MISMATCH/);
  await expect(violationRow(page, "Orders.status")).toBeVisible();
  await expect(violationRow(page, "Orders.CustomerId")).toHaveCount(0);
});

test("a connection admin approves an exception with a reason; it moves to 예외 처리됨, then is revoked", async ({ page }) => {
  const { maria } = state().connections;
  await page.goto(`/c/${maria.id}/naming`);
  const row = violationRow(page, "Orders.status");
  await expect(row).toBeVisible();
  const before = Number(await summaryValue(page, "오류").innerText());
  await row.getByRole("checkbox").click();

  await page.getByRole("button", { name: "예외 승인" }).click();
  const dialog = page.getByRole("dialog", { name: /예외 승인/ });
  await expect(dialog.getByRole("button", { name: "승인", exact: true })).toBeDisabled(); // a reason is required
  await dialog.getByLabel("사유").fill(REASON);
  await dialog.getByRole("button", { name: "승인", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "1건 처리했습니다" })).toBeVisible();

  await expect(violationRow(page, "Orders.status")).toHaveCount(0); // no longer open
  await expect(summaryValue(page, "예외")).toHaveText("1");
  await expect(summaryValue(page, "오류")).toHaveText(String(before - 1));

  await page.getByRole("combobox", { name: "상태" }).selectOption("excepted");
  await expect(page).toHaveURL(/status=excepted/);
  const excepted = violationRow(page, "Orders.status");
  await expect(excepted).toBeVisible();
  await expect(excepted).toContainText(`예외: ${REASON}`);
  await expect(violationRow(page, "Orders.CustomerId")).toHaveCount(0);

  await excepted.getByRole("checkbox").click();
  await page.getByRole("button", { name: "예외 해제" }).click();
  await expect(page.getByRole("status").filter({ hasText: "1건 처리했습니다" })).toBeVisible();
  await expect(violationRow(page, "Orders.status")).toHaveCount(0);
  await expect(summaryValue(page, "예외")).toHaveText("0");

  await page.getByRole("combobox", { name: "상태" }).selectOption("open");
  await expect(violationRow(page, "Orders.status")).toBeVisible();
  await expect(summaryValue(page, "오류")).toHaveText(String(before));
});

test("approve once more so the audit log has both exception actions, then revoke through the API", async ({ page }) => {
  const { maria } = state().connections;
  await page.goto(`/c/${maria.id}/naming?rule=DOMAIN_MISMATCH`);
  await violationRow(page, "Orders.status").getByRole("checkbox").click();
  await page.getByRole("button", { name: "예외 승인" }).click();
  await page.getByRole("dialog", { name: /예외 승인/ }).getByLabel("사유").fill(REASON);
  await page.getByRole("dialog", { name: /예외 승인/ }).getByRole("button", { name: "승인", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "1건 처리했습니다" })).toBeVisible();
  await revokeAllExceptions(maria.id);
  await page.reload();
  await expect(violationRow(page, "Orders.status")).toBeVisible();
});

test.describe("as the editor (not a system admin)", () => {
  test.use({ storageState: storageOf("editor") });

  test("the glossary is read-only: tables are visible, write controls are absent, the API says 403", async ({ page }) => {
    await page.goto("/glossary");
    await expect(page.getByRole("table", { name: "단어" }).getByRole("row", { name: /고객 CUST/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "추가", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "가져오기", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^수정: / })).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^삭제: / })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "내보내기(Excel)" })).toBeVisible();

    const api = await apiAs("editor");
    const res = await api.post(`${API}/glossary/words`, { data: { name: "금지", abbreviation: "FORBID" } });
    expect(res.status()).toBe(403);
    await api.dispose();
  });

  test("the naming page shows violations but offers no exception buttons or checkboxes", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(`/c/${maria.id}/naming`);
    await expect(violationRow(page, "Orders.status")).toBeVisible();
    await expect(page.getByRole("button", { name: "예외 승인" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "예외 해제" })).toHaveCount(0);
    await expect(page.getByRole("table").getByRole("checkbox")).toHaveCount(0);

    const api = await apiAs("editor");
    const columnId = ((await (await api.get(`${API}/connections/${maria.id}/naming?rule=DOMAIN_MISMATCH`)).json()) as { violations: { columnId: string }[] }).violations[0]!.columnId;
    const res = await api.post(`${API}/connections/${maria.id}/naming/exceptions`, { data: { items: [{ columnId, rule: "DOMAIN_MISMATCH", reason: "x" }] } });
    expect(res.status()).toBe(403);
    await api.dispose();
  });

  test("searching the Korean term finds the physical column's tables and says so", async ({ page }) => {
    const { maria } = state().connections;
    await page.goto(`/c/${maria.id}/search?q=${enc(TERM_NAME)}`);
    await expect(page.getByRole("searchbox", { name: "객체 검색" })).toHaveValue(TERM_NAME);
    await expect(page.getByText(`용어 '${TERM_NAME}' → ORDER_NO 로도 찾았습니다`)).toBeVisible();
    // Both tables that have an order_no column are found through the physical name.
    await expect(page.getByRole("link", { name: /^Orders$/ }).first()).toBeVisible();
    await expect(page.getByRole("link", { name: /^OrderItems$/ }).first()).toBeVisible();

    // The term-columns API resolves the term to the physical columns.
    const api = await apiAs("editor");
    const res = await api.get(`${API}/connections/${maria.id}/naming/term-columns?term=${enc(TERM_NAME)}`);
    expect(res.status()).toBe(200);
    expect(JSON.stringify(await res.json())).toContain("order_no");
    await api.dispose();
  });
});

test("the audit log records the glossary import and both naming exception actions", async ({ page }) => {
  await page.goto("/admin/audit");
  const form = page.getByRole("form", { name: "감사 로그 필터" });
  await form.getByLabel("사용자").fill(state().users.admin.login);
  await form.getByRole("button", { name: "검색", exact: true }).click();
  const table = page.getByRole("table", { name: "감사 로그 목록" });
  await expect(table).toBeVisible();
  // Shown with their Korean labels (raw action id stays in the cell tooltip).
  for (const action of ["용어 사전 가져오기", "표준 단어 수정", "명명 규칙 예외 승인", "명명 규칙 예외 해제"]) {
    const row = table.getByRole("row").filter({ has: page.getByRole("cell", { name: action, exact: true }) }).first();
    await expect(row, action).toBeVisible();
    await expect(row.locator(".badge")).toHaveText("성공");
  }
  // Values (the reason text, glossary names) are never recorded.
  await expect(table).not.toContainText(REASON);
  await expect(table).not.toContainText(EDITED_DESCRIPTION);
});

test("clean up: the glossary is emptied and the naming check turns itself off again", async ({ page }) => {
  await clearGlossary();
  const api = await apiAs("admin");
  const g = await getGlossary(api);
  expect([g.words.length, g.domains.length, g.terms.length]).toEqual([0, 0, 0]);
  await api.dispose();
  const { maria } = state().connections;
  await page.goto(`/c/${maria.id}/naming`);
  await expect(page.getByText("용어 사전을 먼저 등록하세요")).toBeVisible();
});
