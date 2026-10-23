// @vitest-environment jsdom
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { EvidenceStatus, SourceEvidenceDto, SourceEvidenceResponse } from "@gptdba/core";
import { paths } from "../src/api/endpoints";
import { CID, COL, makeFetch, obj, renderApp, scenario, type FakeFetch } from "./helpers";

const base = `/api/v1/connections/${CID}`;
const enc = encodeURIComponent;
const P1 = "procedure:public.p1";
const EV = `${base}/objects/${enc(P1)}/evidence`;

const evidence = (over: Partial<SourceEvidenceDto> = {}): SourceEvidenceDto => ({
  objectId: P1,
  extractorVersion: 1,
  status: "complete",
  references: [],
  units: [],
  redactions: 0,
  ...over,
});
const resp = (e?: SourceEvidenceDto, over: Partial<SourceEvidenceResponse> = {}): SourceEvidenceResponse => ({ evidence: e, stale: false, ...(e ? { extractedAt: "2026-03-01T09:00:00Z", collectionId: COL } : {}), ...over });

function evFake(get: () => SourceEvidenceResponse, post?: () => [number, unknown]): FakeFetch {
  const fake = makeFetch(scenario());
  fake.routes[`GET ${base}/objects/${enc(P1)}`] = () => [200, { connectionId: CID, collectionId: COL, object: obj("p1", "procedure"), overlay: null }];
  fake.routes[`GET ${base}/objects/${enc(P1)}/dependencies`] = () => [
    200,
    { connectionId: CID, collectionId: COL, objectId: P1, uses: [], usedBy: [], truncated: false, support: { collected: true, catalogKinds: ["table"], parsedKinds: ["procedure"] } },
  ];
  fake.routes[`GET ${EV}`] = () => [200, get()];
  if (post) fake.routes[`POST ${EV}`] = post;
  return fake;
}
const open = async (fake: FakeFetch) => {
  renderApp(`/c/${CID}/o/${enc(P1)}`, fake);
  await userEvent.click(await screen.findByRole("link", { name: "의존성" }));
  return await screen.findByRole("region", { name: "소스 근거" });
};
const posts = (fake: FakeFetch) => fake.calls.filter((c) => c.method === "POST" && c.path.endsWith("/evidence"));

describe("evidence paths", () => {
  it("builds the evidence url", () => {
    expect(paths.evidence("c1", "a/b")).toBe("/api/v1/connections/c1/objects/a%2Fb/evidence");
  });
});

describe("소스 근거", () => {
  it("empty state: extract posts and renders the result", async () => {
    let done = false;
    const fake = evFake(
      () => (done ? resp(evidence({ units: [{ name: "p1", startLine: 1, endLine: 9, references: [], statements: [], comments: [], dynamicSqlLines: [], truncated: false }] })) : resp()),
      () => {
        done = true;
        return [200, resp(evidence({ units: [{ name: "p1", startLine: 1, endLine: 9, references: [], statements: [], comments: [], dynamicSqlLines: [], truncated: false }] }))];
      },
    );
    const sec = await open(fake);
    expect(await within(sec).findByText("소스 근거를 아직 만들지 않았습니다")).toBeTruthy();
    await userEvent.click(within(sec).getByRole("button", { name: "근거 추출" }));
    expect(await within(sec).findByText("완료")).toBeTruthy();
    expect(posts(fake)).toHaveLength(1);
    expect(within(sec).getByText("p1")).toBeTruthy();
    expect(within(sec).getByText("1-9줄")).toBeTruthy();
    expect(within(sec).getByRole("button", { name: "다시 추출" })).toBeTruthy();
  });

  it.each([
    ["complete", "완료"],
    ["partial", "부분"],
    ["truncated", "잘림"],
    ["no_source", "소스 없음"],
    ["unsupported", "미지원"],
    ["permission_denied", "권한 부족"],
    ["failed", "실패"],
  ] as [EvidenceStatus, string][])("status %s is %s", async (status, label) => {
    const sec = await open(evFake(() => resp(evidence({ status, ...(status === "failed" ? { errorCode: "TIMEOUT" } : {}) }))));
    expect(await within(sec).findByText(label)).toBeTruthy();
    if (status === "failed") expect(within(sec).getByText("TIMEOUT")).toBeTruthy();
  });

  it("shows references with 추정 badge and lines, statements, comments, redactions, dynamic SQL and stale", async () => {
    const sec = await open(
      evFake(() =>
        resp(
          evidence({
            redactions: 3,
            units: [
              {
                name: "p1",
                startLine: 2,
                endLine: 20,
                references: [
                  { objectId: "table:public.orders", origin: "catalog", estimated: false, lines: [4] },
                  { objectId: "table:public.guess", origin: "parsed", estimated: true, lines: [7, 9] },
                ],
                statements: [{ kind: "select", line: 4, snippet: "SELECT * FROM orders", objectIds: [] }],
                comments: [{ line: 3, text: "목적 설명" }],
                dynamicSqlLines: [12],
                truncated: false,
              },
            ],
          }),
          { stale: true },
        ),
      ),
    );
    expect(await within(sec).findByText("오래됨")).toBeTruthy();
    expect(within(sec).getByText("정제한 값 3개")).toBeTruthy();
    const link = within(sec).getByRole("link", { name: "public.orders" });
    expect(link.getAttribute("href")).toContain(enc("table:public.orders"));
    const guess = within(sec).getByRole("link", { name: "public.guess" }).closest("li")!;
    expect(within(guess).getByText("추정")).toBeTruthy();
    expect(guess.textContent).toContain("7줄, 9줄");
    expect(within(within(sec).getByRole("link", { name: "public.orders" }).closest("li")!).queryByText("추정")).toBeNull();
    expect(within(sec).getByText("SELECT * FROM orders").tagName).toBe("CODE");
    expect(within(sec).getByText("SELECT")).toBeTruthy();
    expect(within(sec).getByText("목적 설명")).toBeTruthy();
    expect(within(sec).getByText(/동적 SQL — 이 줄의 참조는 확정할 수 없습니다/).textContent).toContain("12줄");
  });

  it("no stale badge when fresh", async () => {
    const sec = await open(evFake(() => resp(evidence())));
    await within(sec).findByText("완료");
    expect(within(sec).queryByText("오래됨")).toBeNull();
  });

  it("BUSY shows the safe message", async () => {
    const fake = evFake(
      () => resp(),
      () => [503, { code: "BUSY", message: "internal detail" }],
    );
    const sec = await open(fake);
    await userEvent.click(await within(sec).findByRole("button", { name: "근거 추출" }));
    expect((await within(sec).findByRole("alert")).textContent).toBe("원본 DB가 바쁩니다. 잠시 후 다시 시도하세요");
  });

  it("other failures show a generic message, not the server text", async () => {
    const fake = evFake(
      () => resp(),
      () => [500, { code: "INTERNAL", message: "secret stack" }],
    );
    const sec = await open(fake);
    await userEvent.click(await within(sec).findByRole("button", { name: "근거 추출" }));
    await waitFor(() => expect(within(sec).getByRole("alert").textContent).not.toContain("secret"));
  });

  it("button is disabled while running", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const fake = evFake(() => resp());
    fake.routes[`POST ${EV}`] = async () => {
      await gate;
      return [200, resp(evidence())];
    };
    const sec = await open(fake);
    await userEvent.click(await within(sec).findByRole("button", { name: "근거 추출" }));
    expect((within(sec).getByRole("button", { name: "추출 중..." }) as HTMLButtonElement).disabled).toBe(true);
    release();
    expect(await within(sec).findByText("완료")).toBeTruthy();
  });
});
