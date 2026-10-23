import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { NamingRule, NamingViolationDto } from "@gptdba/core";
import { Loading, QueryError } from "../../components/QueryError";
import { namingMessages as t, namingRuleLabels } from "../../i18n/messages";
import { levelAtLeast } from "../../lib/levels";
import { urls } from "../../lib/urls";
import { useNaming, useNamingExceptions } from "../../namingQueries";
import { useConnection, useLevel, useRegisterTab, useSchemas } from "../../queries";
import { useRouteIds } from "../../routeIds";
import { ExceptionDialog } from "./ExceptionDialog";

type Status = "open" | "excepted" | "all";
const STATUSES: Status[] = ["open", "excepted", "all"];
const STATUS_LABEL: Record<Status, string> = { open: t.statusOpen, excepted: t.statusExcepted, all: t.statusAll };
const RULES = Object.keys(namingRuleLabels) as NamingRule[];
const keyOf = (v: NamingViolationDto) => `${v.columnId}|${v.rule}`;
const fullName = (v: NamingViolationDto) => `${v.schemaName}.${v.objectName}.${v.columnName}`;

export function NamingPage() {
  const { cid = "" } = useRouteIds();
  const [params, setParams] = useSearchParams();
  const isAdmin = levelAtLeast(useLevel(cid), "admin");
  const connection = useConnection(cid).data;
  useRegisterTab(connection ? `${t.title} · ${connection.name}` : undefined);
  const status: Status = STATUSES.find((s) => s === params.get("status")) ?? "open";
  const rule = params.get("rule") || undefined;
  const severity = params.get("severity") || undefined;
  const schema = params.get("schema") || undefined;
  const schemas = useSchemas(cid, undefined);
  const list = useNaming(cid, { status, rule, severity, schema });
  const { approve, revoke } = useNamingExceptions(cid);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [dialog, setDialog] = useState(false);
  const [outcome, setOutcome] = useState<{ ok: boolean; text: string } | null>(null);

  const update = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next);
    setSelected(new Set());
  };

  const first = list.data?.pages[0];
  const rows = list.data?.pages.flatMap((p) => p.violations) ?? [];
  const summary = first?.summary;
  const emptyGlossary = first !== undefined && first.glossaryVersion === 0;
  const chosen = rows.filter((r) => selected.has(keyOf(r)));
  const toApprove = chosen.filter((r) => !r.exception);
  const toRevoke = chosen.filter((r) => r.exception);
  const toggle = (k: string, on: boolean) => setSelected((s) => new Set(on ? [...s, k] : [...s].filter((x) => x !== k)));

  return (
    <section>
      <p className="crumbs">
        <Link to={urls.connection(cid)}>←</Link>
      </p>
      <h1>{t.title}</h1>
      {list.isPending ? <Loading /> : null}
      {list.isError ? <QueryError error={list.error} onRetry={() => void list.refetch()} /> : null}
      {emptyGlossary ? (
        <p className="state muted">
          {t.emptyGlossary} <Link to={urls.glossary()}>{t.toGlossary}</Link>
        </p>
      ) : null}
      {first && !emptyGlossary && summary ? (
        <>
          <dl className="props" role="group" aria-label={t.summary}>
            <dt>{t.checked}</dt>
            <dd>{summary.columns}</dd>
            <dt>{t.compliance}</dt>
            <dd>{summary.columns === 0 ? "-" : `${Math.round((summary.compliant / summary.columns) * 100)}%`}</dd>
            <dt>{t.errors}</dt>
            <dd>{summary.errors}</dd>
            <dt>{t.warnings}</dt>
            <dd>{summary.warnings}</dd>
            <dt>{t.excepted}</dt>
            <dd>{summary.excepted}</dd>
          </dl>
          <div className="chips">
            <select aria-label={t.statusLabel} value={status} onChange={(e) => update({ status: e.target.value === "open" ? undefined : e.target.value })}>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABEL[s]}
                </option>
              ))}
            </select>
            <select aria-label={t.rule} value={rule ?? ""} onChange={(e) => update({ rule: e.target.value || undefined })}>
              <option value="">{t.allRules}</option>
              {RULES.map((r) => (
                <option key={r} value={r}>
                  {namingRuleLabels[r]}
                </option>
              ))}
            </select>
            <select aria-label={t.severity} value={severity ?? ""} onChange={(e) => update({ severity: e.target.value || undefined })}>
              <option value="">{t.allSeverities}</option>
              <option value="error">{t.severityError}</option>
              <option value="warning">{t.severityWarning}</option>
            </select>
            <select aria-label={t.schema} value={schema ?? ""} onChange={(e) => update({ schema: e.target.value || undefined })}>
              <option value="">{t.allSchemas}</option>
              {schemas.data?.schemas.map((s) => (
                <option key={s.id} value={s.name}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          {isAdmin ? (
            <div className="form-actions">
              {status !== "excepted" ? (
                <button type="button" disabled={toApprove.length === 0} onClick={() => setDialog(true)}>
                  {t.approve}
                </button>
              ) : null}
              {status !== "open" ? (
                <button
                  type="button"
                  disabled={toRevoke.length === 0 || revoke.isPending}
                  onClick={() =>
                    revoke.mutate(
                      toRevoke.map((r) => ({ columnId: r.columnId, rule: r.rule })),
                      {
                        onSuccess: () => {
                          setSelected(new Set());
                          setOutcome({ ok: true, text: t.result(toRevoke.length) });
                        },
                        onError: () => setOutcome({ ok: false, text: t.failed }),
                      },
                    )
                  }
                >
                  {t.revoke}
                </button>
              ) : null}
            </div>
          ) : null}
          <div role="status" aria-live="polite">
            {outcome ? <p className={outcome.ok ? "muted" : "state-error"}>{outcome.text}</p> : null}
          </div>
          {list.isSuccess && rows.length === 0 ? <p className="state muted">{t.empty}</p> : null}
          {rows.length > 0 ? (
            <table className="grid">
              <thead>
                <tr>
                  {isAdmin ? <th /> : null}
                  <th>{t.colColumn}</th>
                  <th>{t.colType}</th>
                  <th>{t.colRule}</th>
                  <th>{t.colMessage}</th>
                  <th>{t.colSuggestion}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={keyOf(r)}>
                    {isAdmin ? (
                      <td>
                        <input type="checkbox" aria-label={t.select(fullName(r))} checked={selected.has(keyOf(r))} onChange={(e) => toggle(keyOf(r), e.target.checked)} />
                      </td>
                    ) : null}
                    <td>
                      <Link to={urls.object(cid, r.objectId)}>{fullName(r)}</Link>
                    </td>
                    <td>{r.dataType}</td>
                    <td>
                      <span className={`badge ${r.severity === "error" ? "badge-conf-high" : "badge-conf-medium"}`}>{namingRuleLabels[r.rule] ?? r.rule}</span>
                    </td>
                    <td>
                      <div>{r.message}</div>
                      {r.exception ? <div className="muted">{t.exceptionBy(r.exception.reason, r.exception.approvedBy?.displayName)}</div> : null}
                    </td>
                    <td>{r.suggestion ?? ""}</td>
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
        </>
      ) : null}
      {dialog ? (
        <ExceptionDialog
          count={toApprove.length}
          busy={approve.isPending}
          failed={approve.isError}
          onCancel={() => setDialog(false)}
          onSubmit={(reason) =>
            approve.mutate(
              { items: toApprove.map((r) => ({ columnId: r.columnId, rule: r.rule, reason })) },
              {
                onSuccess: () => {
                  setDialog(false);
                  setSelected(new Set());
                  setOutcome({ ok: true, text: t.result(toApprove.length) });
                },
              },
            )
          }
        />
      ) : null}
    </section>
  );
}
