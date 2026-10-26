import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { ClassificationListItemDto } from "@gptdba/core";
import { ApiRequestError } from "../../api/http";
import { Loading, QueryError } from "../../components/QueryError";
import { useClassificationList, useClassificationSettings, useDecideAny } from "../../classificationQueries";
import { classificationMessages as t, classificationRoleLabels } from "../../i18n/messages";
import { urls } from "../../lib/urls";
import { useCanEdit } from "../../overlayQueries";
import { useConnection, useRegisterTab } from "../../queries";
import { useRouteIds } from "../../routeIds";
import { DecisionBadge, percent, roleLabel, StatusBadge } from "./classificationParts";

const STATUSES = ["recommended", "needs_review", "unclassified", "failed", "pending"] as const;
const DECISIONS = ["accepted", "modified", "rejected"] as const;
const nameOf = (i: ClassificationListItemDto) => `${i.object.schemaName}.${i.object.name}`;

export function ClassificationPage() {
  const { cid = "" } = useRouteIds();
  const [params, setParams] = useSearchParams();
  const canEdit = useCanEdit(cid);
  const connection = useConnection(cid).data;
  useRegisterTab(connection ? `${t.pageTitle} · ${connection.name}` : undefined);
  const settings = useClassificationSettings(cid);
  const filters = {
    status: params.get("status") || undefined,
    business: params.get("business") || undefined,
    role: params.get("role") || undefined,
    decision: params.get("decision") || undefined,
  };
  const list = useClassificationList(cid, filters);
  const bulk = useDecideAny(cid);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [businessDraft, setBusinessDraft] = useState(filters.business ?? "");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: number; skipped: string[]; failed: string[] } | null>(null);

  const update = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next);
    setSelected(new Set());
  };
  const rows: ClassificationListItemDto[] = list.data?.pages.flatMap((p) => p.items) ?? [];
  const selectable = (i: ClassificationListItemDto) => i.recommendation?.classifiedAt != null;
  const toggle = (id: string, on: boolean) => setSelected((s) => new Set(on ? [...s, id] : [...s].filter((x) => x !== id)));

  const acceptSelected = async () => {
    const chosen = rows.filter((r) => selected.has(r.objectId));
    if (chosen.length === 0) return;
    setBusy(true);
    const result = { ok: 0, skipped: [] as string[], failed: [] as string[] };
    const done = new Set<string>();
    for (const r of chosen) {
      try {
        await bulk.decide(r.objectId, { decision: "accepted", expectedVersion: r.version });
        result.ok += 1;
        done.add(r.objectId);
      } catch (e) {
        if (e instanceof ApiRequestError && e.status === 409) result.skipped.push(t.bulkSkipped(nameOf(r)));
        else result.failed.push(t.bulkFailed(nameOf(r)));
      }
    }
    bulk.done();
    setSelected((s) => new Set([...s].filter((id) => !done.has(id))));
    setOutcome(result);
    setBusy(false);
  };

  return (
    <section>
      <p className="crumbs">
        <Link to={urls.connection(cid)}>←</Link>
      </p>
      <h1>{t.pageTitle}</h1>
      {settings.data && !settings.data.enabled ? <p className="state muted">{t.offNote}</p> : null}
      <div className="chips">
        <select aria-label={t.filterStatus} value={filters.status ?? ""} onChange={(e) => update({ status: e.target.value || undefined })}>
          <option value="">{t.allStatuses}</option>
          {STATUSES.map((s) => (
            <option key={s} value={s}>
              {t.status[s]}
            </option>
          ))}
        </select>
        <select aria-label={t.filterRole} value={filters.role ?? ""} onChange={(e) => update({ role: e.target.value || undefined })}>
          <option value="">{t.allRoles}</option>
          {Object.entries(classificationRoleLabels).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </select>
        <select aria-label={t.filterDecision} value={filters.decision ?? ""} onChange={(e) => update({ decision: e.target.value || undefined })}>
          <option value="">{t.allDecisions}</option>
          <option value="none">{t.noDecision}</option>
          {DECISIONS.map((d) => (
            <option key={d} value={d}>
              {t.decision[d]}
            </option>
          ))}
        </select>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            update({ business: businessDraft.trim() || undefined });
          }}
        >
          <input aria-label={t.filterBusiness} placeholder={t.businessPlaceholder} value={businessDraft} onChange={(e) => setBusinessDraft(e.target.value)} />{" "}
          <button type="submit">{t.applyFilter}</button>
        </form>
      </div>
      {canEdit ? (
        <div className="form-actions">
          <button type="button" disabled={selected.size === 0 || busy} onClick={() => void acceptSelected()}>
            {t.acceptSelected}
          </button>
        </div>
      ) : null}
      <div role="status" aria-live="polite">
        {outcome ? (
          <>
            <p>{t.bulkDone(outcome.ok, outcome.skipped.length, outcome.failed.length)}</p>
            {outcome.skipped.length + outcome.failed.length > 0 ? (
              <ul className="state-error">
                {[...outcome.skipped, ...outcome.failed].map((f, i) => (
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
      {rows.length > 0 ? (
        <table className="grid">
          <thead>
            <tr>
              {canEdit ? (
                <th>
                  <input
                    type="checkbox"
                    aria-label={t.selectAll}
                    checked={rows.filter(selectable).length > 0 && rows.filter(selectable).every((r) => selected.has(r.objectId))}
                    onChange={(e) => setSelected(e.target.checked ? new Set(rows.filter(selectable).map((r) => r.objectId)) : new Set())}
                  />
                </th>
              ) : null}
              <th>{t.colObject}</th>
              <th>{t.colBusiness}</th>
              <th>{t.colRole}</th>
              <th>{t.colTags}</th>
              <th>{t.colStatus}</th>
              <th>{t.colConfidence}</th>
              <th>{t.colDecision}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.objectId}>
                {canEdit ? (
                  <td>
                    <input type="checkbox" aria-label={t.selectRow(nameOf(r))} disabled={!selectable(r)} checked={selected.has(r.objectId)} onChange={(e) => toggle(r.objectId, e.target.checked)} />
                  </td>
                ) : null}
                <td>
                  <Link to={urls.object(cid, r.objectId)}>{nameOf(r)}</Link>
                </td>
                <td>{r.recommendation?.business ?? ""}</td>
                <td>{r.recommendation ? roleLabel(r.recommendation.role) : ""}</td>
                <td>{r.recommendation?.tags.join(", ") ?? ""}</td>
                <td>
                  {r.recommendation ? <StatusBadge status={r.recommendation.status} /> : null}
                  {r.hasNewerRecommendation ? <span className="badge badge-newer"> {t.newerRecommendation}</span> : null}
                </td>
                <td>{r.recommendation ? percent(r.recommendation.confidence) : ""}</td>
                <td>{r.decision ? <DecisionBadge decision={r.decision.decision} /> : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {list.hasNextPage ? (
        <button type="button" onClick={() => void list.fetchNextPage()} disabled={list.isFetchingNextPage}>
          {t.more}
        </button>
      ) : null}
    </section>
  );
}
