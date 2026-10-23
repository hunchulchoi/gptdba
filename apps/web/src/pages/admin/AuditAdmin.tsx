import { useMutation } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { useSearchParams } from "react-router";
import type { AuditEventDto } from "@gptdba/core";
import type { AuditFilters } from "../../api/endpoints";
import { exportErrorText } from "../../components/ExportDialog";
import { Loading, QueryError } from "../../components/QueryError";
import { useEnv } from "../../context";
import { auditMessages as t } from "../../i18n/messages";
import { useAdminConnections, useAuditLog, useUserSearch } from "../../adminQueries";
import { AdminNav } from "./AdminNav";

const KEYS = ["user", "connection", "category", "action", "outcome", "from", "to"] as const;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Date input value (YYYY-MM-DD) -> ISO instant at the start/end of that day in the user's local time. */
function dayBound(value: string | undefined, end: boolean): string | undefined {
  const m = value ? DAY.exec(value) : null;
  if (!m) return undefined;
  const d = end ? new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59, 999) : new Date(+m[1], +m[2] - 1, +m[3], 0, 0, 0, 0);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

function toFilters(params: URLSearchParams): AuditFilters {
  const f: AuditFilters = {};
  for (const k of ["user", "connection", "category", "action", "outcome"] as const) {
    const v = params.get(k)?.trim();
    if (v) f[k] = v;
  }
  const from = dayBound(params.get("from") ?? undefined, false);
  const to = dayBound(params.get("to") ?? undefined, true);
  if (from) f.from = from;
  if (to) f.to = to;
  return f;
}

const fmtTime = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("ko-KR");
};
/** Korean label; MCP tool calls (`mcp.<tool>`) read as "MCP: <tool>"; unknown actions show as is. */
const actionLabel = (a: string) => t.actions[a] ?? (a.startsWith("mcp.") ? `MCP: ${a.slice(4)}` : a);

function authLabel(actor: AuditEventDto["actor"]): string {
  const base = t.auth[actor.authMethod] ?? actor.authMethod;
  return actor.authMethod === "token" && actor.tokenPrefix ? `${base} ${actor.tokenPrefix}…` : base;
}

const detailValue = (v: unknown) => (Array.isArray(v) ? v.join(", ") : String(v));

export function AuditAdmin() {
  const [params, setParams] = useSearchParams();
  const filters = toFilters(params);
  const log = useAuditLog(filters);
  const conns = useAdminConnections(true);
  const connName = new Map((conns.data?.connections ?? []).map((c) => [c.id, c.name]));
  const events = log.data?.pages.flatMap((p) => p.events) ?? [];
  const retention = log.data?.pages[0]?.retentionDays;
  const { exportAudit, saveBlob } = useEnv();
  const exporter = useMutation({ mutationFn: () => exportAudit(filters), onSuccess: ({ blob, filename }) => saveBlob(blob, filename) });

  return (
    <section>
      <h1>{t.title}</h1>
      <AdminNav />
      <FilterForm key={params.toString()} params={params} connections={[...connName]} onApply={(next) => setParams(next)} />
      <p className="form-actions">
        <button type="button" onClick={() => exporter.mutate()} disabled={exporter.isPending}>
          {exporter.isPending ? t.exporting : t.exportCsv}
        </button>
      </p>
      {exporter.isError ? (
        <p role="alert" className="state-error">
          {exportErrorText(exporter.error)}
        </p>
      ) : null}
      {log.isPending ? <Loading /> : null}
      {log.isError ? <QueryError error={log.error} onRetry={() => void log.refetch()} /> : null}
      {log.isSuccess && events.length === 0 ? <p className="state muted">{t.empty}</p> : null}
      {log.isSuccess && events.length > 0 ? (
        <table className="grid" aria-label={t.table}>
          <thead>
            <tr>
              <th />
              <th>{t.colAt}</th>
              <th>{t.colUser}</th>
              <th>{t.colAuth}</th>
              <th>{t.colCategory}</th>
              <th>{t.colAction}</th>
              <th>{t.colOutcome}</th>
              <th>{t.colConnection}</th>
              <th>{t.colTarget}</th>
              <th>{t.colIp}</th>
            </tr>
          </thead>
          <tbody>
            {events.map((e) => (
              <EventRow key={e.id} e={e} connection={e.connectionId ? (connName.get(e.connectionId) ?? e.connectionId) : ""} />
            ))}
          </tbody>
        </table>
      ) : null}
      {log.hasNextPage ? (
        <p>
          <button type="button" onClick={() => void log.fetchNextPage()} disabled={log.isFetchingNextPage}>
            {t.more}
          </button>
        </p>
      ) : null}
      {retention !== undefined ? <p className="muted">{t.retention(retention)}</p> : null}
    </section>
  );
}

function FilterForm({ params, connections, onApply }: { params: URLSearchParams; connections: [string, string][]; onApply: (p: URLSearchParams) => void }) {
  const users = useUserSearch("", 200);
  const [draft, setDraft] = useState<Record<string, string>>(() => Object.fromEntries(KEYS.map((k) => [k, params.get(k) ?? ""])));
  const set = (k: string, v: string) => setDraft((d) => ({ ...d, [k]: v }));
  const logins = (users.data?.users ?? []).map((u) => u.login);
  return (
    <form
      className="adminform card"
      aria-label={t.filters}
      onSubmit={(e) => {
        e.preventDefault();
        const next = new URLSearchParams();
        for (const k of KEYS) if (draft[k]?.trim()) next.set(k, draft[k].trim());
        onApply(next);
      }}
    >
      <label>
        {t.user}
        <input list="audit-users" value={draft.user} onChange={(e) => set("user", e.target.value)} placeholder={t.userHint} autoComplete="off" />
        <datalist id="audit-users">
          {logins.map((l) => (
            <option key={l} value={l} />
          ))}
        </datalist>
      </label>
      <label>
        {t.connection}
        <select value={draft.connection} onChange={(e) => set("connection", e.target.value)}>
          <option value="">{t.all}</option>
          {connections.map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t.category}
        <select value={draft.category} onChange={(e) => set("category", e.target.value)}>
          <option value="">{t.all}</option>
          {Object.entries(t.categories).map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t.outcome}
        <select value={draft.outcome} onChange={(e) => set("outcome", e.target.value)}>
          <option value="">{t.all}</option>
          {Object.entries(t.outcomes).map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t.action}
        <input value={draft.action} onChange={(e) => set("action", e.target.value)} autoComplete="off" />
      </label>
      <label>
        {t.from}
        <input type="date" value={draft.from} onChange={(e) => set("from", e.target.value)} />
      </label>
      <label>
        {t.to}
        <input type="date" value={draft.to} onChange={(e) => set("to", e.target.value)} />
      </label>
      <p className="form-actions">
        <button type="submit">{t.search}</button>
        <button type="button" onClick={() => onApply(new URLSearchParams())}>
          {t.reset}
        </button>
      </p>
    </form>
  );
}

function EventRow({ e, connection }: { e: AuditEventDto; connection: string }) {
  const [open, setOpen] = useState(false);
  const label = actionLabel(e.action);
  const details = Object.entries(e.details ?? {});
  return (
    <Fragment>
      <tr>
        <td>
          <button type="button" aria-expanded={open} aria-label={open ? t.collapse(label) : t.expand(label)} onClick={() => setOpen(!open)}>
            {open ? "▾" : "▸"}
          </button>
        </td>
        <td>{fmtTime(e.at)}</td>
        <td>{e.actor.login ?? t.unknownUser}</td>
        <td>{authLabel(e.actor)}</td>
        <td>{t.categories[e.category] ?? e.category}</td>
        <td title={e.action}>{label}</td>
        <td>
          <span className={`badge badge-${e.outcome === "success" ? "succeeded" : "failed"}`}>{t.outcomes[e.outcome] ?? e.outcome}</span>
        </td>
        <td>{connection}</td>
        <td>{e.target ?? ""}</td>
        <td>{e.ip ?? ""}</td>
      </tr>
      {open ? (
        <tr>
          <td />
          <td colSpan={9}>
            <dl>
              <dt>{t.route}</dt>
              <dd>{e.route}</dd>
              <dt>{t.method}</dt>
              <dd>{e.method}</dd>
              <dt>{t.status}</dt>
              <dd>{e.status}</dd>
              {e.userAgent ? (
                <>
                  <dt>{t.userAgent}</dt>
                  <dd>{e.userAgent}</dd>
                </>
              ) : null}
              {details.map(([k, v]) => (
                <Fragment key={k}>
                  <dt>{k}</dt>
                  <dd>{detailValue(v)}</dd>
                </Fragment>
              ))}
            </dl>
          </td>
        </tr>
      ) : null}
    </Fragment>
  );
}
