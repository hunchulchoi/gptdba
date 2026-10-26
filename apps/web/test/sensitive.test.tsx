// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { CID, COL, makeFetch, obj, renderApp, scenario, type FakeFetch } from "./helpers";

const base = `/api/v1/connections/${CID}`;
const main = () => screen.getByRole("main");

const col = (id: string, name: string, over: Record<string, unknown> = {}) => ({
  objectId: "table:public.cust",
  schemaName: "public",
  objectName: "cust",
  objectKind: "table",
  columnId: id,
  columnName: name,
  dataType: "varchar(20)",
  overlayVersion: null,
  ...over,
});
const CAND = [
  col("c1", "jumin_no", { comment: "주민등록번호", candidate: { category: "resident_id", confidence: "high", reasons: ["name:jumin_no", "comment:주민등록번호"] } }),
  col("c2", "cust_tel", { dataType: "text", overlayVersion: 3, candidate: { category: "phone", confidence: "medium", reasons: ["name:tel"] } }),
  col("c3", "email", { objectId: "table:public.ord", objectName: "ord", candidate: { category: "email", confidence: "high", reasons: ["name:email"] } }),
];
const DECIDED = (status: "confirmed" | "dismissed") => [
  col("d1", "jumin_no", { overlayVersion: 2, decision: { status, category: "resident_id", decidedBy: { id: "u1", displayName: "김철수" }, decidedAt: "2026-02-01T00:00:00Z" } }),
];
const summaryOf = { candidates: 3, confirmed: 1, dismissed: 1 };

function sensFake(level = "edit", post?: (body: unknown) => [number, unknown]): FakeFetch {
  const fake = makeFetch(scenario({ level }));
  fake.routes[`GET ${base}/sensitive`] = ({ url }) => {
    const status = url.searchParams.get("status") ?? "candidate";
    const cursor = url.searchParams.get("cursor");
    if (status === "candidate" && !cursor) return [200, { connectionId: CID, collectionId: COL, columns: CAND.slice(0, 2), summary: summaryOf, nextCursor: "n1" }];
    if (status === "candidate") return [200, { connectionId: CID, collectionId: COL, columns: CAND.slice(2), summary: summaryOf }];
    return [200, { connectionId: CID, collectionId: COL, columns: DECIDED(status as "confirmed"), summary: summaryOf }];
  };
  fake.routes[`POST ${base}/sensitive/decisions`] = ({ body }) => (post ? post(body) : [200, { results: (body as { items: { columnId: string }[] }).items.map((i) => ({ columnId: i.columnId, ok: true, overlayVersion: 9 })) }]);
  return fake;
}
const posts = (fake: FakeFetch) => fake.calls.filter((c) => c.method === "POST" && c.path.endsWith("/sensitive/decisions"));

describe("sensitive page", () => {
  it("lists candidates grouped by table with confidence, reasons and Korean category labels; tabs show counts", async () => {
    renderApp(`/c/${CID}/sensitive`, sensFake());
    expect(await within(main()).findByRole("heading", { name: "민감정보" })).toBeTruthy();
    const cand = await screen.findByRole("tab", { name: /후보/ });
    expect(cand.getAttribute("aria-selected")).toBe("true");
    expect(cand.textContent).toContain("3");
    expect(screen.getByRole("tab", { name: /확정/ }).textContent).toContain("1");
    expect(screen.getByRole("tab", { name: /제외됨/ }).textContent).toContain("1");
    const link = await screen.findByRole("link", { name: "public.cust" });
    expect(link.getAttribute("href")).toBe(`/c/${CID}/o/table%3Apublic.cust`);
    expect(screen.getByText("주민등록번호", { selector: "td" })).toBeTruthy();
    expect(screen.getByText("높음")).toBeTruthy();
    expect(screen.getByText("보통")).toBeTruthy();
    expect(screen.getByText("이름: jumin_no")).toBeTruthy();
    expect(screen.getByText("주석: 주민등록번호")).toBeTruthy();
    const sel = screen.getByRole("combobox", { name: "분류: jumin_no" }) as HTMLSelectElement;
    expect(sel.value).toBe("resident_id");
    expect(Array.from(sel.options).map((o) => o.textContent)).toContain("주민등록번호");
    expect(Array.from(sel.options)).toHaveLength(14);
  });

  it("confirms the selected columns with the chosen category and overlay version, then refetches", async () => {
    const user = userEvent.setup();
    const fake = sensFake();
    renderApp(`/c/${CID}/sensitive`, fake);
    await user.click(await screen.findByRole("checkbox", { name: "선택: cust_tel" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "분류: cust_tel" }), "other");
    const before = fake.calls.filter((c) => c.method === "GET" && c.path.includes("/sensitive")).length;
    await user.click(screen.getByRole("button", { name: "확정" }));
    await waitFor(() => expect(posts(fake)).toHaveLength(1));
    expect(posts(fake)[0].body).toEqual({ items: [{ objectId: "table:public.cust", columnId: "c2", decision: "confirm", category: "other", expectedVersion: 3 }] });
    await waitFor(() => expect(fake.calls.filter((c) => c.method === "GET" && c.path.includes("/sensitive")).length).toBeGreaterThan(before));
    expect((await screen.findByRole("status")).textContent).toContain("1건");
  });

  it("dismisses as a false positive", async () => {
    const user = userEvent.setup();
    const fake = sensFake();
    renderApp(`/c/${CID}/sensitive`, fake);
    await user.click(await screen.findByRole("checkbox", { name: "선택: jumin_no" }));
    await user.click(screen.getByRole("button", { name: "오탐 제외" }));
    await waitFor(() => expect(posts(fake)).toHaveLength(1));
    expect(posts(fake)[0].body).toEqual({ items: [{ objectId: "table:public.cust", columnId: "c1", decision: "dismiss", category: "resident_id", expectedVersion: null }] });
  });

  it("shows per-item failures; VERSION_CONFLICT gets the Korean hint", async () => {
    const user = userEvent.setup();
    const fake = sensFake("edit", () => [200, { results: [{ columnId: "c1", ok: false, code: "VERSION_CONFLICT" }, { columnId: "c2", ok: true, overlayVersion: 4 }] }]);
    renderApp(`/c/${CID}/sensitive`, fake);
    await user.click(await screen.findByRole("checkbox", { name: "선택: jumin_no" }));
    await user.click(screen.getByRole("checkbox", { name: "선택: cust_tel" }));
    await user.click(screen.getByRole("button", { name: "확정" }));
    const live = await screen.findByRole("status");
    await waitFor(() => expect(live.textContent).toContain("다른 사람이 먼저 바꿨습니다. 새로고침 후 다시 시도하세요."));
    expect(live.textContent).toContain("jumin_no");
    expect(live.getAttribute("aria-live")).toBe("polite");
  });

  it("is read-only without edit permission", async () => {
    renderApp(`/c/${CID}/sensitive`, sensFake("read"));
    await screen.findByRole("link", { name: "public.cust" });
    expect(within(main()).queryAllByRole("checkbox")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "확정" })).toBeNull();
    expect(screen.queryByRole("button", { name: "오탐 제외" })).toBeNull();
  });

  it("loads more pages with the cursor", async () => {
    const user = userEvent.setup();
    const fake = sensFake();
    renderApp(`/c/${CID}/sensitive`, fake);
    await user.click(await screen.findByRole("button", { name: "더 보기" }));
    expect(await screen.findByText("email", { selector: "td" })).toBeTruthy();
    expect(fake.calls.some((c) => c.path.includes("cursor=n1"))).toBe(true);
  });

  it("confirmed tab offers 해제 which clears the decision", async () => {
    const user = userEvent.setup();
    const fake = sensFake();
    renderApp(`/c/${CID}/sensitive`, fake);
    await user.click(await screen.findByRole("tab", { name: /^확정/ }));
    await waitFor(() => expect(fake.calls.some((c) => c.path.includes("status=confirmed"))).toBe(true));
    await user.click(await screen.findByRole("checkbox", { name: "선택: jumin_no" }));
    expect(screen.queryByRole("button", { name: "오탐 제외" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "해제" }));
    await waitFor(() => expect(posts(fake)).toHaveLength(1));
    expect(posts(fake)[0].body).toEqual({ items: [{ objectId: "table:public.cust", columnId: "d1", decision: "clear", expectedVersion: 2 }] });
  });

  it("has a nav entry on the connection", async () => {
    renderApp(`/c/${CID}`, sensFake());
    const link = await screen.findByRole("link", { name: "민감정보" });
    expect(link.getAttribute("href")).toBe(`/c/${CID}/sensitive`);
  });
});

describe("object columns", () => {
  const colsFake = (level: string) => {
    const fake = sensFake(level);
    fake.routes[`GET ${base}/objects/table%3Apublic.t0/columns`] = () => [
      200,
      {
        connectionId: CID,
        collectionId: COL,
        objectId: "table:public.t0",
        columns: [
          { id: "k1", name: "id", ordinal: 1, dataType: "bigint", nullable: false, overlay: null },
          { id: "k2", name: "hp", ordinal: 2, dataType: "text", nullable: true, overlay: { version: 5, personalInfo: true }, sensitive: { status: "confirmed", category: "phone" } },
          { id: "k3", name: "addr", ordinal: 3, dataType: "text", nullable: true, overlay: { version: 7 }, candidate: { category: "address", confidence: "high", reasons: ["name:addr"] } },
        ],
      },
    ];
    return fake;
  };

  it("badges confirmed columns and shows candidate badge with quick actions for editors", async () => {
    const user = userEvent.setup();
    const fake = colsFake("edit");
    renderApp(`/c/${CID}/o/table%3Apublic.t0?tab=columns`, fake);
    expect(await screen.findByText("민감정보: 전화번호")).toBeTruthy();
    const cand = screen.getByText("민감정보 후보: 주소");
    expect(cand.className).toContain("badge-candidate");
    await user.click(screen.getByRole("button", { name: "민감정보 확정: addr" }));
    await waitFor(() => expect(posts(fake)).toHaveLength(1));
    expect(posts(fake)[0].body).toEqual({ items: [{ objectId: "table:public.t0", columnId: "k3", decision: "confirm", category: "address", expectedVersion: 7 }] });
  });

  it("excludes a candidate from the quick action", async () => {
    const user = userEvent.setup();
    const fake = colsFake("edit");
    renderApp(`/c/${CID}/o/table%3Apublic.t0?tab=columns`, fake);
    await user.click(await screen.findByRole("button", { name: "민감정보 제외: addr" }));
    await waitFor(() => expect(posts(fake)).toHaveLength(1));
    expect((posts(fake)[0].body as { items: { decision: string }[] }).items[0].decision).toBe("dismiss");
  });

  it("hides the quick actions from read-only users but keeps the badges", async () => {
    renderApp(`/c/${CID}/o/table%3Apublic.t0?tab=columns`, colsFake("read"));
    await screen.findByText("민감정보 후보: 주소");
    expect(screen.queryByRole("button", { name: "민감정보 확정: addr" })).toBeNull();
  });

  it("the 개인정보 checkbox reflects the confirmed sensitive status", async () => {
    const user = userEvent.setup();
    renderApp(`/c/${CID}/o/table%3Apublic.t0?tab=columns`, colsFake("edit"));
    await user.click(await screen.findByRole("button", { name: "열 편집: hp" }));
    expect((screen.getByRole("checkbox", { name: "개인정보: hp" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByRole("checkbox", { name: "암호화: hp" })).toBeTruthy();
  });

  describe("the 개인정보 checkbox goes through the decisions endpoint", () => {
  const put = (fake: FakeFetch) => fake.calls.filter((c) => c.method === "PUT" && c.path.includes("/overlays/columns"));
  const open = async (user: ReturnType<typeof userEvent.setup>, fake: FakeFetch, name: string) => {
    renderApp(`/c/${CID}/o/table%3Apublic.t0?tab=columns`, fake);
    await user.click(await screen.findByRole("button", { name: `열 편집: ${name}` }));
  };

  it("unchecking a confirmed column clears the decision with the overlay version, without an overlay write", async () => {
    const user = userEvent.setup();
    const fake = colsFake("edit");
    await open(user, fake, "hp");
    await user.click(screen.getByRole("checkbox", { name: "개인정보: hp" }));
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(posts(fake)).toHaveLength(1));
    expect(posts(fake)[0].body).toEqual({ items: [{ objectId: "table:public.t0", columnId: "k2", decision: "clear", expectedVersion: 5 }] });
    expect(put(fake)).toHaveLength(0);
  });

  it("checking a candidate column confirms it with the candidate category", async () => {
    const user = userEvent.setup();
    const fake = colsFake("edit");
    await open(user, fake, "addr");
    await user.click(screen.getByRole("checkbox", { name: "개인정보: addr" }));
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(posts(fake)).toHaveLength(1));
    expect(posts(fake)[0].body).toEqual({ items: [{ objectId: "table:public.t0", columnId: "k3", decision: "confirm", category: "address", expectedVersion: 7 }] });
    expect(put(fake)).toHaveLength(0);
  });

  it("a text edit plus the checkbox writes the overlay without personalInfo, then decides with the new version", async () => {
    const user = userEvent.setup();
    const fake = colsFake("edit");
    fake.routes[`PUT ${base}/overlays/columns/k1`] = () => [200, { overlay: { version: 1, comment: "PK" } }];
    await open(user, fake, "id");
    await user.type(screen.getByLabelText("팀 설명: id"), "PK");
    await user.click(screen.getByRole("checkbox", { name: "개인정보: id" }));
    await user.click(screen.getByRole("button", { name: "저장" }));
    await waitFor(() => expect(posts(fake)).toHaveLength(1));
    expect(put(fake)[0].body).toEqual({ objectId: "table:public.t0", expectedVersion: null, comment: "PK" });
    expect(posts(fake)[0].body).toEqual({ items: [{ objectId: "table:public.t0", columnId: "k1", decision: "confirm", category: "other", expectedVersion: 1 }] });
  });
  });
});

describe("search", () => {
  it("shows a badge for sensitive column hits", async () => {
    const fake = makeFetch(scenario());
    fake.routes[`GET ${base}/search`] = () => [
      200,
      {
        connectionId: CID,
        collectionId: COL,
        query: "hp",
        hits: [{ object: obj("cust", "table"), score: 1, reasons: [{ mode: "partial", detail: `column "hp"` }], sensitiveColumns: [{ columnId: "column:public.cust.hp", name: "hp", category: "phone" }] }],
        degraded: [],
        indexedCollectionId: COL,
      },
    ];
    renderApp(`/c/${CID}/search?q=hp`, fake);
    expect(await screen.findByText("민감정보: 전화번호")).toBeTruthy();
  });
});

describe("preview", () => {
  it("greys masked columns with a tooltip and header label", async () => {
    const fake = makeFetch(scenario({ level: "read" }));
    fake.routes["GET /api/v1/auth/me"] = () => [200, { user: { id: "u1", login: "kim", displayName: "김철수", isSystemAdmin: false }, connections: [{ connectionId: CID, level: "read", canPreview: true }] }];
    fake.routes[`GET ${base}/objects/table%3Apublic.t0/preview`] = () => [
      200,
      { connectionId: CID, collectionId: COL, objectId: "table:public.t0", columns: ["id", "hp"], rows: [["1", "••••"], ["2", "••••"]], limit: 50, truncated: false, maskedColumns: ["hp"] },
    ];
    renderApp(`/c/${CID}/o/table%3Apublic.t0?tab=preview`, fake);
    const cells = await screen.findAllByTitle("민감정보(관리자만 볼 수 있음)");
    expect(cells.length).toBeGreaterThanOrEqual(2);
    expect(cells.some((c) => c.tagName === "TD" && c.className.includes("masked"))).toBe(true);
    expect(screen.getByRole("columnheader", { name: /hp/ }).textContent).toContain("민감정보");
    expect(screen.getByRole("columnheader", { name: "id" })).toBeTruthy();
  });

  it("hides the preview tab when the server switched previews off (GPTWEB-14)", async () => {
    const fake = makeFetch(scenario({ level: "read" }));
    fake.routes["GET /api/v1/auth/me"] = () => [200, { user: { id: "u1", login: "kim", displayName: "김철수", isSystemAdmin: false }, connections: [{ connectionId: CID, level: "read", canPreview: true }], previewEnabled: false }];
    renderApp(`/c/${CID}/o/table%3Apublic.t0?tab=preview`, fake);
    await screen.findAllByRole("link", { name: /개요|Overview/ });
    expect(screen.queryByRole("link", { name: "미리보기" })).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "id" })).toBeNull();
  });
});
