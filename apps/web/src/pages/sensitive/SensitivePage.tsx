import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { SensitiveColumnDto, SensitiveDecisionsWriteDto } from "@gptdba/core";
import { Loading, QueryError } from "../../components/QueryError";
import { sensitiveCategoryLabels, sensitiveMessages as t } from "../../i18n/messages";
import { urls } from "../../lib/urls";
import { useCanEdit } from "../../overlayQueries";
import { useConnection, useRegisterTab, useSchemas } from "../../queries";
import { useRouteIds } from "../../routeIds";
import { useSensitive, useSensitiveDecisions, type SensitiveTab } from "../../sensitiveQueries";
import { categoryLabel, failureMessage } from "./sensitiveParts";

const TABS: SensitiveTab[] = ["candidate", "confirmed", "dismissed"];
const TAB_LABEL: Record<SensitiveTab, string> = { candidate: t.tabCandidate, confirmed: t.tabConfirmed, dismissed: t.tabDismissed };
const COUNT_KEY = { candidate: "candidates", confirmed: "confirmed", dismissed: "dismissed" } as const;
const CATEGORIES = Object.keys(sensitiveCategoryLabels);

export function SensitivePage() {
  const { cid = "" } = useRouteIds();
  const [params, setParams] = useSearchParams();
  const canEdit = useCanEdit(cid);
  const connection = useConnection(cid).data;
  useRegisterTab(connection ? `${t.pageTitle} · ${connection.name}` : undefined);
  const raw = params.get("tab");
  const tab: SensitiveTab = TABS.find((x) => x === raw) ?? "candidate";
  const schema = params.get("schema") || undefined;
  const category = params.get("category") || undefined;
  const schemas = useSchemas(cid, undefined);
  const list = useSensitive(cid, { status: tab, schema, category });
  const write = useSensitiveDecisions(cid);

  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [picked, setPicked] = useState<Record<string, string>>({});
  const [outcome, setOutcome] = useState<{ ok: number; failures: string[] } | null>(null);

  const update = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next);
    setSelected(new Set());
  };

  const rows: SensitiveColumnDto[] = list.data?.pages.flatMap((p) => p.columns) ?? [];
  const summary = list.data?.pages[0]?.summary;
  const groups = new Map<string, SensitiveColumnDto[]>();
  for (const r of rows) groups.set(r.objectId, [...(groups.get(r.objectId) ?? []), r]);

  const categoryOf = (r: SensitiveColumnDto): string => picked[r.columnId] ?? r.decision?.category ?? r.candidate?.category ?? "other";
  const toggle = (id: string, on: boolean) => setSelected((s) => new Set(on ? [...s, id] : [...s].filter((x) => x !== id)));

  const run = (decision: "confirm" | "dismiss" | "clear") => {
    const chosen = rows.filter((r) => selected.has(r.columnId));
    if (chosen.length === 0) return;
    const body: SensitiveDecisionsWriteDto = {
      items: chosen.map((r) => ({
        objectId: r.objectId,
        columnId: r.columnId,
        decision,
        ...(decision === "clear" ? {} : { category: categoryOf(r) as never }),
        expectedVersion: r.overlayVersion,
      })),
    };
    write.mutate(body, {
      onSuccess: (res) => {
        const okIds = new Set(res.results.filter((x) => x.ok).map((x) => x.columnId));
        setSelected((s) => new Set([...s].filter((id) => !okIds.has(id))));
        setOutcome({
          ok: okIds.size,
          failures: res.results.filter((x) => !x.ok).map((x) => t.failure(chosen.find((c) => c.columnId === x.columnId)?.columnName ?? x.columnId, failureMessage(x.code))),
        });
      },
      onError: () => setOutcome({ ok: 0, failures: [t.requestFailed] }),
    });
  };

  return (
    <section>
      <p className="crumbs">
        <Link to={urls.connection(cid)}>←</Link>
      </p>
      <h1>{t.pageTitle}</h1>
      <div role="tablist" aria-label={t.tabsLabel} className="chips">
        {TABS.map((x) => (
          <button key={x} type="button" role="tab" aria-selected={x === tab} className={x === tab ? "chip active" : "chip"} onClick={() => update({ tab: x === "candidate" ? undefined : x })}>
            {TAB_LABEL[x]}
            {summary ? ` (${summary[COUNT_KEY[x]]})` : ""}
          </button>
        ))}
      </div>
      <div className="chips">
        <select aria-label={t.schemaFilter} value={schema ?? ""} onChange={(e) => update({ schema: e.target.value || undefined })}>
          <option value="">{t.allSchemas}</option>
          {schemas.data?.schemas.map((s) => (
            <option key={s.id} value={s.name}>
              {s.name}
            </option>
          ))}
        </select>
        <select aria-label={t.categoryFilter} value={category ?? ""} onChange={(e) => update({ category: e.target.value || undefined })}>
          <option value="">{t.allCategories}</option>
          {CATEGORIES.map((c) => (
            <option key={c} value={c}>
              {categoryLabel(c)}
            </option>
          ))}
        </select>
      </div>
      {canEdit ? (
        <div className="form-actions">
          {tab === "candidate" ? (
            <>
              <button type="button" disabled={selected.size === 0 || write.isPending} onClick={() => run("confirm")}>
                {t.confirm}
              </button>
              <button type="button" disabled={selected.size === 0 || write.isPending} onClick={() => run("dismiss")}>
                {t.dismiss}
              </button>
            </>
          ) : (
            <button type="button" disabled={selected.size === 0 || write.isPending} onClick={() => run("clear")}>
              {t.clear}
            </button>
          )}
        </div>
      ) : null}
      <div role="status" aria-live="polite">
        {outcome ? (
          <>
            <p>{t.result(outcome.ok, outcome.failures.length)}</p>
            {outcome.failures.length > 0 ? (
              <ul className="state-error">
                {outcome.failures.map((f, i) => (
                  <li key={i}>{f}</li>
                ))}
              </ul>
            ) : null}
          </>
        ) : null}
      </div>
      {list.isPending ? <Loading /> : null}
      {list.isError ? <QueryError error={list.error} onRetry={() => void list.refetch()} /> : null}
      {list.isSuccess && rows.length === 0 ? <p className="state muted">{t.empty}</p> : null}
      {[...groups.entries()].map(([oid, items]) => {
        const name = `${items[0].schemaName}.${items[0].objectName}`;
        const ids = items.map((i) => i.columnId);
        return (
          <section key={oid} aria-label={name}>
            <h2>
              <Link to={urls.object(cid, oid)}>{name}</Link>
            </h2>
            <table className="grid">
              <thead>
                <tr>
                  {canEdit ? (
                    <th>
                      <input type="checkbox" aria-label={t.selectGroup(name)} checked={ids.every((id) => selected.has(id))} onChange={(e) => setSelected((s) => new Set(e.target.checked ? [...s, ...ids] : [...s].filter((x) => !ids.includes(x))))} />
                    </th>
                  ) : null}
                  <th>{t.colName}</th>
                  <th>{t.colType}</th>
                  <th>{t.colComment}</th>
                  <th>{t.colCategory}</th>
                  {tab === "candidate" ? <th>{t.colConfidence}</th> : <th>{t.colDecided}</th>}
                  <th>{t.colReasons}</th>
                </tr>
              </thead>
              <tbody>
                {items.map((r) => (
                  <tr key={r.columnId}>
                    {canEdit ? (
                      <td>
                        <input type="checkbox" aria-label={t.selectRow(r.columnName)} checked={selected.has(r.columnId)} onChange={(e) => toggle(r.columnId, e.target.checked)} />
                      </td>
                    ) : null}
                    <td>{r.columnName}</td>
                    <td>{r.dataType}</td>
                    <td>{r.comment ?? ""}</td>
                    <td>
                      {canEdit && tab === "candidate" ? (
                        <select aria-label={t.categoryOf(r.columnName)} value={categoryOf(r)} onChange={(e) => setPicked((p) => ({ ...p, [r.columnId]: e.target.value }))}>
                          {CATEGORIES.map((c) => (
                            <option key={c} value={c}>
                              {categoryLabel(c)}
                            </option>
                          ))}
                        </select>
                      ) : (
                        categoryLabel(categoryOf(r))
                      )}
                    </td>
                    <td>
                      {tab === "candidate" ? (
                        r.candidate ? <span className={`badge badge-conf-${r.candidate.confidence}`}>{t.confidence[r.candidate.confidence]}</span> : null
                      ) : (
                        r.decision?.decidedBy?.displayName ?? ""
                      )}
                    </td>
                    <td>
                      <ul className="reasons">
                        {(r.candidate?.reasons ?? []).map((x, i) => (
                          <li key={i}>{t.reason(x)}</li>
                        ))}
                      </ul>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        );
      })}
      {list.hasNextPage ? (
        <button type="button" onClick={() => void list.fetchNextPage()} disabled={list.isFetchingNextPage}>
          {t.more}
        </button>
      ) : null}
    </section>
  );
}
