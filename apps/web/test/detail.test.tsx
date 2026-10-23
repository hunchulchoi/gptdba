// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CID, COL, goTo, makeFetch, obj, renderApp, scenario, type FakeFetch } from "./helpers";

const base = `/api/v1/connections/${CID}`;
const main = () => screen.getByRole("main");
const location = () => screen.getByTestId("location").textContent;
const tabsNav = () => screen.getByRole("navigation", { name: "객체 탭" });
const tabNames = () => within(tabsNav()).getAllByRole("link").map((a) => a.textContent);
const enc = encodeURIComponent;

function detailFake(kind: string, name: string, extra: Record<string, unknown> = {}, overlay: unknown = null): { fake: FakeFetch; id: string } {
  const fake = makeFetch(scenario());
  const id = `${kind}:public.${name}`;
  fake.routes[`GET ${base}/objects/${enc(id)}`] = () => [200, { connectionId: CID, collectionId: COL, object: { ...obj(name, kind), ...extra }, overlay }];
  fake.routes[`GET ${base}/objects/${enc(id)}/columns`] = () => [200, { connectionId: CID, collectionId: COL, objectId: id, columns: [{ id: "c1", name: "id", ordinal: 1, dataType: "int", nullable: false, overlay: null }] }];
  fake.routes[`GET ${base}/objects/${enc(id)}/keys`] = () => [200, { connectionId: CID, collectionId: COL, objectId: id, primaryKeys: [], foreignKeys: [] }];
  fake.routes[`GET ${base}/objects/${enc(id)}/indexes`] = () => [200, { connectionId: CID, collectionId: COL, objectId: id, indexes: [] }];
  fake.routes[`GET ${base}/objects/${enc(id)}/ddl`] = () => [200, { connectionId: CID, collectionId: COL, objectId: id, kind, ddl: `CREATE ${kind} ${name};` }];
  return { fake, id };
}

const ddlCalls = (fake: FakeFetch) => fake.calls.filter((c) => c.path.includes("/ddl"));

describe("kind to tabs", () => {
  const cases: [string, string[]][] = [
    ["table", ["개요", "열", "키", "인덱스", "DDL", "이력", "변경", "의존성"]],
    ["view", ["개요", "열", "DDL", "이력", "변경", "의존성"]],
    ["procedure", ["개요", "DDL", "이력", "변경", "의존성"]],
    ["function", ["개요", "DDL", "이력", "변경", "의존성"]],
    ["package", ["개요", "DDL", "이력", "변경", "의존성"]],
    ["trigger", ["개요", "DDL", "이력", "변경", "의존성"]],
    ["sequence", ["개요", "DDL", "이력", "변경", "의존성"]],
  ];
  for (const [kind, expected] of cases) {
    it(`${kind}: ${expected.join(" / ")}`, async () => {
      const { fake, id } = detailFake(kind, "x");
      renderApp(`/c/${CID}/o/${enc(id)}`, fake);
      await within(main()).findByRole("heading", { name: "x" });
      expect(tabNames()).toEqual(expected);
    });
  }

  it("a tab that the kind does not have falls back to the first tab", async () => {
    const { fake, id } = detailFake("sequence", "x");
    renderApp(`/c/${CID}/o/${enc(id)}?tab=columns`, fake);
    await within(main()).findByRole("heading", { name: "x" });
    expect(within(tabsNav()).getByRole("link", { name: "개요" }).getAttribute("aria-current")).toBe("page");
    expect(fake.calls.some((c) => c.path.includes("/columns"))).toBe(false);
  });

  it("garbage ?tab= falls back to overview", async () => {
    const { fake, id } = detailFake("table", "x");
    renderApp(`/c/${CID}/o/${enc(id)}?tab=nope`, fake);
    await within(main()).findByRole("heading", { name: "x" });
    expect(within(tabsNav()).getByRole("link", { name: "개요" }).getAttribute("aria-current")).toBe("page");
  });

  it("?tab= survives a direct load and clicking a tab updates the URL, keeping ?collection=", async () => {
    const user = userEvent.setup();
    const { fake, id } = detailFake("table", "x");
    renderApp(`/c/${CID}/o/${enc(id)}?collection=${COL}&tab=columns`, fake);
    expect(await within(main()).findByText("int")).toBeTruthy();
    expect(within(tabsNav()).getByRole("link", { name: "열" }).getAttribute("aria-current")).toBe("page");
    await user.click(within(tabsNav()).getByRole("link", { name: "인덱스" }));
    expect(location()).toBe(`/c/${CID}/o/${enc(id)}?collection=${COL}&tab=indexes`);
  });

  it("switching tabs keeps a single screen tab for the object", async () => {
    const user = userEvent.setup();
    const { fake, id } = detailFake("table", "x");
    renderApp(`/c/${CID}/o/${enc(id)}`, fake);
    await within(main()).findByRole("heading", { name: "x" });
    await user.click(within(tabsNav()).getByRole("link", { name: "열" }));
    await user.click(within(tabsNav()).getByRole("link", { name: "키" }));
    expect(screen.getAllByRole("tab", { name: "x" })).toHaveLength(1);
    expect(screen.getByRole("tab", { name: "x" }).getAttribute("aria-selected")).toBe("true");
  });
});

describe("overview", () => {
  it("table: estimate label with analyzed time, usage status, tags, comment", async () => {
    const { fake, id } = detailFake("table", "x", { rowCount: 12345, rowCountAnalyzedAt: "2026-02-03T04:05:06Z" }, { version: 1, tags: ["핵심"], usageStatus: "inactive", comment: "내 설명", updatedAt: "2026-01-01T00:00:00Z" });
    renderApp(`/c/${CID}/o/${enc(id)}`, fake);
    await within(main()).findByRole("heading", { name: "x" });
    expect(within(main()).getByText(/추정/)).toBeTruthy();
    expect(within(main()).getByText(/12,345/)).toBeTruthy();
    expect(within(main()).getByText(/2026-02-03/)).toBeTruthy();
    expect(within(main()).getByText("미사용")).toBeTruthy();
    expect(within(main()).getByText("핵심")).toBeTruthy();
  });

  it("routine: signature and status; no row count", async () => {
    const { fake, id } = detailFake("procedure", "p", { signature: ["a integer", "b text"], objectStatus: "invalid" });
    renderApp(`/c/${CID}/o/${enc(id)}`, fake);
    await within(main()).findByRole("heading", { name: "p" });
    expect(within(main()).getByText("a integer, b text")).toBeTruthy();
    expect(within(main()).getByText("유효하지 않음")).toBeTruthy();
    expect(within(main()).queryByText(/추정/)).toBeNull();
  });

  it("trigger: link to the target table", async () => {
    const { fake, id } = detailFake("trigger", "trg", { tableId: "table:public.t0" });
    renderApp(`/c/${CID}/o/${enc(id)}`, fake);
    await within(main()).findByRole("heading", { name: "trg" });
    const link = within(main()).getByRole("link", { name: "public.t0" });
    expect(link.getAttribute("href")).toBe(`/c/${CID}/o/table%3Apublic.t0`);
  });
});

describe("keys and indexes", () => {
  function keysFake() {
    const { fake, id } = detailFake("table", "orders");
    fake.routes[`GET ${base}/objects/${enc(id)}/columns`] = () => [
      200,
      { connectionId: CID, collectionId: COL, objectId: id, columns: [{ id: "o.id", name: "id", ordinal: 1, dataType: "int", nullable: false, overlay: null }, { id: "o.cust", name: "customer_id", ordinal: 2, dataType: "int", nullable: false, overlay: null }] },
    ];
    fake.routes[`GET ${base}/objects/${enc("table:public.customers")}/columns`] = () => [
      200,
      { connectionId: CID, collectionId: COL, objectId: "table:public.customers", columns: [{ id: "c.id", name: "id", ordinal: 1, dataType: "int", nullable: false, overlay: null }] },
    ];
    fake.routes[`GET ${base}/objects/${enc("table:public.items")}/columns`] = () => [
      200,
      { connectionId: CID, collectionId: COL, objectId: "table:public.items", columns: [{ id: "i.order", name: "order_id", ordinal: 1, dataType: "int", nullable: false, overlay: null }] },
    ];
    fake.routes[`GET ${base}/objects/${enc(id)}/keys`] = () => [
      200,
      {
        connectionId: CID,
        collectionId: COL,
        objectId: id,
        primaryKeys: [{ id: "pk", tableId: id, name: "orders_pkey", columnIds: ["o.id"] }],
        foreignKeys: [
          { id: "f1", name: "fk_cust", sourceTableId: id, sourceColumnIds: ["o.cust"], targetTableId: "table:public.customers", targetColumnIds: ["c.id"] },
          { id: "f2", name: "fk_items_order", sourceTableId: "table:public.items", sourceColumnIds: ["i.order"], targetTableId: id, targetColumnIds: ["o.id"] },
        ],
      },
    ];
    fake.routes[`GET ${base}/objects/${enc(id)}/indexes`] = () => [
      200,
      {
        connectionId: CID,
        collectionId: COL,
        objectId: id,
        indexes: [
          { id: "i1", tableId: id, name: "orders_pkey", unique: true, columnIds: ["o.id"] },
          { id: "i2", tableId: id, name: "ix_cust_id", unique: false, columnIds: ["o.cust", "o.id"] },
        ],
      },
    ];
    return { fake, id };
  }

  it("splits foreign keys into referencing and referenced, with links and column mapping", async () => {
    const { fake, id } = keysFake();
    renderApp(`/c/${CID}/o/${enc(id)}?tab=keys`, fake);
    const pk = await within(main()).findByRole("region", { name: "기본 키" });
    expect(within(pk).getByText("orders_pkey")).toBeTruthy();
    expect(within(pk).getByText("id")).toBeTruthy();
    const out = within(main()).getByRole("region", { name: "참조하는 외래 키" });
    expect(within(out).getByText("fk_cust")).toBeTruthy();
    expect(within(out).queryByText("fk_items_order")).toBeNull();
    expect(within(out).getByRole("link", { name: "public.customers" }).getAttribute("href")).toBe(`/c/${CID}/o/table%3Apublic.customers`);
    await waitFor(() => expect(within(out).getByText("customer_id → id")).toBeTruthy());
    const inc = within(main()).getByRole("region", { name: "참조되는 외래 키" });
    expect(within(inc).getByText("fk_items_order")).toBeTruthy();
    expect(within(inc).queryByText("fk_cust")).toBeNull();
    expect(within(inc).getByRole("link", { name: "public.items" }).getAttribute("href")).toBe(`/c/${CID}/o/table%3Apublic.items`);
    await waitFor(() => expect(within(inc).getByText("order_id → id")).toBeTruthy());
  });

  it("empty foreign key sections say so", async () => {
    const { fake, id } = detailFake("table", "lonely");
    renderApp(`/c/${CID}/o/${enc(id)}?tab=keys`, fake);
    expect(await within(main()).findByText("기본 키가 없습니다")).toBeTruthy();
    expect(within(main()).getAllByText("외래 키가 없습니다")).toHaveLength(2);
  });

  it("indexes show the unique flag and column order", async () => {
    const { fake, id } = keysFake();
    renderApp(`/c/${CID}/o/${enc(id)}?tab=indexes`, fake);
    const row = (await within(main()).findByText("ix_cust_id")).closest("tr") as HTMLElement;
    expect(within(row).getByText("customer_id, id")).toBeTruthy();
    expect(within(row).getByText("아니오")).toBeTruthy();
    const pkRow = within(main()).getByText("orders_pkey").closest("tr") as HTMLElement;
    expect(within(pkRow).getByText("예")).toBeTruthy();
  });

  it("keys and indexes are requested only when their tab is active", async () => {
    const { fake, id } = keysFake();
    renderApp(`/c/${CID}/o/${enc(id)}`, fake);
    await within(main()).findByRole("heading", { name: "orders" });
    expect(fake.calls.some((c) => c.path.includes("/keys") || c.path.includes("/indexes"))).toBe(false);
  });
});

describe("ddl", () => {
  it("is not requested until the DDL tab is opened, then once, and has a copy button", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { fake, id } = detailFake("table", "x");
    renderApp(`/c/${CID}/o/${enc(id)}`, fake);
    await within(main()).findByRole("heading", { name: "x" });
    await user.click(within(tabsNav()).getByRole("link", { name: "열" }));
    expect(ddlCalls(fake)).toHaveLength(0);
    await user.click(within(tabsNav()).getByRole("link", { name: "DDL" }));
    const pre = await within(main()).findByText("CREATE table x;");
    expect(pre.tagName).toBe("PRE");
    await user.click(within(tabsNav()).getByRole("link", { name: "개요" }));
    await user.click(within(tabsNav()).getByRole("link", { name: "DDL" }));
    await within(main()).findByText("CREATE table x;");
    expect(ddlCalls(fake)).toHaveLength(1);
    await user.click(within(main()).getByRole("button", { name: "복사" }));
    expect(writeText).toHaveBeenCalledWith("CREATE table x;");
    expect(await within(main()).findByText("복사했습니다")).toBeTruthy();
  });

  it("direct load of ?tab=ddl requests it once", async () => {
    const { fake, id } = detailFake("function", "f");
    renderApp(`/c/${CID}/o/${enc(id)}?tab=ddl`, fake);
    await within(main()).findByText("CREATE function f;");
    expect(ddlCalls(fake)).toHaveLength(1);
  });

  const errors: [number, string, string][] = [
    [422, "UNSUPPORTED_CAPABILITY", "이 DB에서는 이 객체 종류의 DDL을 제공하지 않습니다"],
    [403, "PERMISSION_DENIED", "원본 DB 계정에 조회 권한이 없습니다"],
    [403, "FORBIDDEN", "이 연결의 DDL을 볼 권한이 없습니다"],
    [503, "AUTHENTICATION_FAILED", "원본 DB에 접속하지 못했습니다. 잠시 후 다시 시도하세요"],
    [503, "CONNECTION_FAILED", "원본 DB에 접속하지 못했습니다. 잠시 후 다시 시도하세요"],
    [503, "TIMEOUT", "원본 DB에 접속하지 못했습니다. 잠시 후 다시 시도하세요"],
    [503, "BUSY", "원본 DB에 접속하지 못했습니다. 잠시 후 다시 시도하세요"],
    [502, "QUERY_FAILED", "원본 DB에서 DDL을 조회하지 못했습니다"],
    [500, "INTERNAL_ERROR", "DDL을 불러오지 못했습니다"],
  ];
  for (const [status, code, text] of errors) {
    it(`${status} ${code}`, async () => {
      const { fake, id } = detailFake("table", "x");
      fake.routes[`GET ${base}/objects/${enc(id)}/ddl`] = () => [status, { code, message: "raw driver text" }];
      renderApp(`/c/${CID}/o/${enc(id)}?tab=ddl`, fake);
      const alert = await within(main()).findByRole("alert");
      expect(alert.textContent).toContain(text);
      expect(alert.textContent).not.toContain("raw driver text");
      expect(ddlCalls(fake)).toHaveLength(1);
    });
  }

  it("FORBIDDEN and PERMISSION_DENIED use different messages", () => {
    const set = new Set(errors.filter((e) => ["FORBIDDEN", "PERMISSION_DENIED"].includes(e[1])).map((e) => e[2]));
    expect(set.size).toBe(2);
  });

  it("does not retry automatically; 다시 시도 refetches once", async () => {
    const user = userEvent.setup();
    const { fake, id } = detailFake("table", "x");
    let n = 0;
    fake.routes[`GET ${base}/objects/${enc(id)}/ddl`] = () => (++n === 1 ? [502, { code: "QUERY_FAILED", message: "x" }] : [200, { connectionId: CID, collectionId: COL, objectId: id, kind: "table", ddl: "OK DDL" }]);
    renderApp(`/c/${CID}/o/${enc(id)}?tab=ddl`, fake);
    await within(main()).findByRole("alert");
    await new Promise((r) => setTimeout(r, 100));
    expect(ddlCalls(fake)).toHaveLength(1);
    await user.click(within(main()).getByRole("button", { name: "다시 시도" }));
    await within(main()).findByText("OK DDL");
    expect(ddlCalls(fake)).toHaveLength(2);
  });
});
