// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { createExporter, parseContentDisposition } from "../src/api/export";
import { CID, COL, makeFetch, renderApp, scenario, type Handler } from "./helpers";

const base = `/api/v1/connections/${CID}`;

describe("parseContentDisposition", () => {
  it("prefers filename* (RFC 5987) over filename", () => {
    expect(parseContentDisposition(`attachment; filename="a.xlsx"; filename*=UTF-8''%EC%A0%95%EC%9D%98%EC%84%9C.xlsx`)).toBe("정의서.xlsx");
  });
  it("falls back to filename=", () => {
    expect(parseContentDisposition(`attachment; filename="plain.md"`)).toBe("plain.md");
  });
  it("returns undefined when absent or malformed", () => {
    expect(parseContentDisposition(null)).toBeUndefined();
    expect(parseContentDisposition("attachment")).toBeUndefined();
    expect(parseContentDisposition("attachment; filename*=UTF-8''%E0%A4%A")).toBeUndefined();
  });
});

describe("createExporter", () => {
  it("builds the query, uses credentials and returns blob + decoded filename", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const exp = createExporter(async (url, init) => {
      calls.push({ url, init });
      return new Response("data", { status: 200, headers: { "content-disposition": `attachment; filename*=UTF-8''%EC%A0%95.md` } });
    });
    const r = await exp(CID, { format: "md", schema: "s1", kind: "table,view", collection: COL });
    expect(calls[0].url).toBe(`${base}/export?format=md&schema=s1&kind=table%2Cview&collection=${COL}`);
    expect(calls[0].init?.credentials).toBe("same-origin");
    expect(r.filename).toBe("정.md");
    expect(await r.blob.text()).toBe("data");
  });
  it("uses a fallback name without a header", async () => {
    const exp = createExporter(async () => new Response("x", { status: 200 }));
    expect((await exp(CID, { format: "xlsx" })).filename).toBe("definitions.xlsx");
  });
  it("throws ApiRequestError from the JSON error body", async () => {
    const exp = createExporter(async () => new Response(JSON.stringify({ code: "EXPORT_TOO_LARGE", message: "big" }), { status: 413 }));
    await expect(exp(CID, { format: "xlsx" })).rejects.toMatchObject({ name: "ApiRequestError", status: 413, code: "EXPORT_TOO_LARGE" });
  });
  it("maps network failure to status 0", async () => {
    const exp = createExporter(async () => {
      throw new Error("x");
    });
    await expect(exp(CID, { format: "xlsx" })).rejects.toMatchObject({ status: 0, code: "NETWORK" });
  });
});

function file(): Handler {
  return () => new Response("FILE", { status: 200, headers: { "content-disposition": `attachment; filename*=UTF-8''out.xlsx` } });
}
const exportCalls = (fake: ReturnType<typeof makeFetch>) => fake.calls.filter((c) => c.path.startsWith(`${base}/export`));

describe("export dialog on the connection overview", () => {
  it("opens, defaults to xlsx + table/view, exports and closes on success", async () => {
    const user = userEvent.setup();
    const fake = makeFetch({ ...scenario(), [`GET ${base}/export`]: file() });
    const saveBlob = vi.fn();
    renderApp(`/c/${CID}`, fake, { saveBlob });
    await user.click(await screen.findByRole("button", { name: "정의서 내보내기" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect((within(dialog).getByRole("radio", { name: /Excel/ }) as HTMLInputElement).checked).toBe(true);
    expect((within(dialog).getByRole("radio", { name: "테이블·뷰만" }) as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).queryByRole("radio", { name: "현재 스키마" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "내보내기" }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledTimes(1));
    expect(saveBlob.mock.calls[0][1]).toBe("out.xlsx");
    expect(exportCalls(fake)[0].path).toBe(`${base}/export?format=xlsx&kind=table%2Cview`);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("markdown + all kinds + pinned collection", async () => {
    const user = userEvent.setup();
    const fake = makeFetch({ ...scenario(), [`GET ${base}/export`]: file() });
    renderApp(`/c/${CID}?collection=${COL}`, fake, { saveBlob: vi.fn() });
    await user.click(await screen.findByRole("button", { name: "정의서 내보내기" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("radio", { name: "Markdown" }));
    await user.click(within(dialog).getByRole("radio", { name: "전체 종류" }));
    await user.click(within(dialog).getByRole("button", { name: "내보내기" }));
    await waitFor(() => expect(exportCalls(fake)).toHaveLength(1));
    expect(exportCalls(fake)[0].path).toBe(`${base}/export?format=md&collection=${COL}`);
  });

  it("cancel closes without a request", async () => {
    const user = userEvent.setup();
    const fake = makeFetch({ ...scenario(), [`GET ${base}/export`]: file() });
    renderApp(`/c/${CID}`, fake, { saveBlob: vi.fn() });
    await user.click(await screen.findByRole("button", { name: "정의서 내보내기" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "취소" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(exportCalls(fake)).toHaveLength(0);
  });

  it.each([
    [413, "EXPORT_TOO_LARGE", "객체나 열이 너무 많습니다. 스키마나 객체를 골라 범위를 좁혀 주세요."],
    [503, "UNAVAILABLE", "다른 내보내기가 진행 중입니다. 잠시 뒤 다시 시도해 주세요."],
    [429, "BUSY", "다른 내보내기가 진행 중입니다. 잠시 뒤 다시 시도해 주세요."],
  ])("shows the %s error in an alert and keeps the dialog", async (status, code, text) => {
    const user = userEvent.setup();
    const fake = makeFetch({ ...scenario(), [`GET ${base}/export`]: () => [status, { code, message: "m" }] });
    const saveBlob = vi.fn();
    renderApp(`/c/${CID}`, fake, { saveBlob });
    await user.click(await screen.findByRole("button", { name: "정의서 내보내기" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "내보내기" }));
    expect((await within(dialog).findByRole("alert")).textContent).toBe(text);
    expect(saveBlob).not.toHaveBeenCalled();
  });

  it("generic error includes the reason; button shows pending text", async () => {
    const user = userEvent.setup();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const fake = makeFetch({
      ...scenario(),
      [`GET ${base}/export`]: async () => {
        await gate;
        return [404, { code: "NOT_FOUND", message: "없는 연결" }];
      },
    });
    renderApp(`/c/${CID}`, fake, { saveBlob: vi.fn() });
    await user.click(await screen.findByRole("button", { name: "정의서 내보내기" }));
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "내보내기" }));
    const pending = await within(dialog).findByRole("button", { name: "만드는 중…" });
    expect((pending as HTMLButtonElement).disabled).toBe(true);
    release();
    expect((await within(dialog).findByRole("alert")).textContent).toContain("없는 연결");
  });
});

describe("export dialog on a schema page", () => {
  it("offers current-schema scope and sends schema=", async () => {
    const user = userEvent.setup();
    const fake = makeFetch({ ...scenario(), [`GET ${base}/export`]: file() });
    renderApp(`/c/${CID}/s/s-public`, fake, { saveBlob: vi.fn() });
    await user.click(await screen.findByRole("button", { name: "정의서 내보내기" }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByRole("radio", { name: "현재 스키마" }) as HTMLInputElement).checked).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "내보내기" }));
    await waitFor(() => expect(exportCalls(fake)).toHaveLength(1));
    expect(exportCalls(fake)[0].path).toBe(`${base}/export?format=xlsx&schema=s-public&kind=table%2Cview`);
  });

  it("ticked objects enable the selected-objects scope", async () => {
    const user = userEvent.setup();
    const fake = makeFetch({ ...scenario(), [`GET ${base}/export`]: file() });
    renderApp(`/c/${CID}/s/s-public`, fake, { saveBlob: vi.fn() });
    await user.click(await screen.findByRole("checkbox", { name: "선택: t0" }));
    await user.click(screen.getByRole("button", { name: "정의서 내보내기" }));
    const dialog = await screen.findByRole("dialog");
    expect((within(dialog).getByRole("radio", { name: "선택한 객체 (1)" }) as HTMLInputElement).checked).toBe(true);
    await user.click(within(dialog).getByRole("button", { name: "내보내기" }));
    await waitFor(() => expect(exportCalls(fake)).toHaveLength(1));
    expect(exportCalls(fake)[0].path).toBe(`${base}/export?format=xlsx&objects=table%3Apublic.t0&kind=table%2Cview`);
  });
});

describe("object page export menu", () => {
  it("exports this object as Excel or Markdown", async () => {
    const user = userEvent.setup();
    const fake = makeFetch({ ...scenario(), [`GET ${base}/export`]: file() });
    const saveBlob = vi.fn();
    renderApp(`/c/${CID}/o/${encodeURIComponent("table:public.t0")}`, fake, { saveBlob });
    await user.click(await screen.findByRole("button", { name: "정의서" }));
    await user.click(screen.getByRole("menuitem", { name: "Markdown" }));
    await waitFor(() => expect(saveBlob).toHaveBeenCalledTimes(1));
    expect(exportCalls(fake)[0].path).toBe(`${base}/export?format=md&objects=table%3Apublic.t0`);
  });

  it("is absent for non table/view kinds", async () => {
    const fake = makeFetch({
      ...scenario(),
      [`GET ${base}/objects/sequence%3Apublic.seq1`]: () => [200, { connectionId: CID, collectionId: COL, object: { id: "sequence:public.seq1", schemaId: "s-public", schemaName: "public", name: "seq1", kind: "sequence" }, overlay: null }],
    });
    renderApp(`/c/${CID}/o/${encodeURIComponent("sequence:public.seq1")}`, fake, { saveBlob: vi.fn() });
    await screen.findByRole("heading", { name: "seq1" });
    expect(screen.queryByRole("button", { name: "정의서" })).toBeNull();
  });
});
