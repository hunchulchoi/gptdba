import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { GrantRow, GrantWrite } from "../../api/endpoints";
import { Loading, QueryError } from "../../components/QueryError";
import { useEnv } from "../../context";
import { adminMessages as t, levelLabels } from "../../i18n/messages";
import { useMe } from "../../queries";
import { useGrants, useUserSearch } from "../../adminQueries";
import { reasonOf } from "./errors";

const LEVELS = ["read", "collect", "edit", "admin"] as const;
const signature = (rows: { userId: string; level: string; canPreview: boolean }[]) =>
  JSON.stringify([...rows].map((r) => [r.userId, r.level, r.canPreview]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
const when = (iso: string) => new Date(iso).toLocaleString("ko-KR");
const label = (r: { login: string | null; userId: string }) => r.login ?? r.userId;

type Stage = null | { kind: "stale"; latest: GrantRow[] } | { kind: "selfAdmin" };

export function PermissionsTab({ cid }: { cid: string }) {
  const query = useGrants(cid);
  if (query.isPending) return <Loading />;
  if (query.isError) return <QueryError error={query.error} onRetry={() => void query.refetch()} />;
  return <Editor key={cid} cid={cid} initial={query.data.grants} />;
}

function Editor({ cid, initial }: { cid: string; initial: GrantRow[] }) {
  const { api } = useEnv();
  const client = useQueryClient();
  const me = useMe().data;
  const [rows, setRows] = useState<GrantRow[]>(initial);
  const [baseline, setBaseline] = useState<GrantRow[]>(initial);
  const [stage, setStage] = useState<Stage>(null);
  const [q, setQ] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const found = useUserSearch(q.trim(), 10, q.trim() !== "");

  const meId = me?.user.id;
  const hadAdmin = (list: GrantRow[]) => list.some((g) => g.userId === meId && g.level === "admin");

  const put = useMutation({
    mutationFn: (list: GrantRow[]) => api.putPermissions(cid, list.map<GrantWrite>((r) => ({ userId: r.userId, level: r.level, canPreview: r.canPreview }))),
    onSuccess: async (res) => {
      setRows(res.grants);
      setBaseline(res.grants);
      setStage(null);
      setDone(true);
      setError(null);
      await Promise.all([client.invalidateQueries({ queryKey: ["me"] }), client.invalidateQueries({ queryKey: ["connections"] })]);
    },
    onError: (e) => {
      setStage(null);
      setError(e);
    },
  });

  /** Sends `list`, asking first when it takes my own admin right away. */
  const send = (list: GrantRow[], confirmed = false) => {
    if (!confirmed && hadAdmin(baseline) && !hadAdmin(list)) {
      setStage({ kind: "selfAdmin" });
      return;
    }
    put.mutate(list);
  };

  // The API replaces the whole list without a version check, so look at the latest list right before sending.
  const onSave = async () => {
    setDone(false);
    setError(null);
    setBusy(true);
    try {
      const latest = (await api.permissions(cid)).grants;
      if (signature(latest) !== signature(baseline)) {
        setStage({ kind: "stale", latest });
        return;
      }
      send(rows);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const patch = (userId: string, change: Partial<GrantRow>) => setRows((prev) => prev.map((r) => (r.userId === userId ? { ...r, ...change } : r)));
  const add = (u: { id: string; login: string; displayName: string }) => {
    setRows((prev) => [...prev, { userId: u.id, login: u.login, displayName: u.displayName, level: "read", canPreview: false, grantedBy: null, grantedAt: "" }]);
    setQ("");
  };
  const candidates = (found.data?.users ?? []).filter((u) => !rows.some((r) => r.userId === u.id));
  const nameOf = (userId: string | null) => (userId ? (rows.find((r) => r.userId === userId)?.login ?? "—") : "—");
  const reason = reasonOf(error);

  return (
    <div>
      <table className="grid">
        <thead>
          <tr>
            <th>{t.grantUser}</th>
            <th>{t.grantLevel}</th>
            <th>{t.grantPreview}</th>
            <th>{t.grantBy}</th>
            <th>{t.grantAt}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.userId}>
              <td>{r.displayName ?? label(r)}</td>
              <td>
                <select aria-label={t.grantLevelOf(label(r))} value={r.level} onChange={(e) => patch(r.userId, { level: e.target.value })}>
                  {LEVELS.map((l) => (
                    <option key={l} value={l}>
                      {levelLabels[l]}
                    </option>
                  ))}
                </select>
              </td>
              <td>
                <input type="checkbox" aria-label={t.grantPreviewOf(label(r))} checked={r.canPreview} onChange={(e) => patch(r.userId, { canPreview: e.target.checked })} />
              </td>
              <td>{nameOf(r.grantedBy)}</td>
              <td>{r.grantedAt ? when(r.grantedAt) : ""}</td>
              <td>
                <button type="button" aria-label={t.grantRevoke(label(r))} onClick={() => setRows((prev) => prev.filter((x) => x.userId !== r.userId))}>
                  {t.grantRevoke(label(r))}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length === 0 ? <p className="state muted">{t.noGrants}</p> : null}
      <div className="adminform">
        <label>
          {t.userSearch}
          <input value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        {q.trim() !== "" && found.isSuccess ? (
          candidates.length === 0 ? (
            <p className="muted">{t.noMatches}</p>
          ) : (
            <ul className="plain">
              {candidates.map((u) => (
                <li key={u.id}>
                  <button type="button" onClick={() => add(u)}>
                    {t.grantAdd(u.login)}
                  </button>{" "}
                  <span className="muted">{u.displayName}</span>
                </li>
              ))}
            </ul>
          )
        ) : null}
        {q.trim() !== "" && found.isError ? <QueryError error={found.error} /> : null}
      </div>

      {stage?.kind === "stale" ? (
        <div role="alert" className="conflict">
          <p>
            <strong>{t.staleTitle}</strong>
          </p>
          <p>{t.staleBody}</p>
          <p className="form-actions">
            <button
              type="button"
              onClick={() => {
                setRows(stage.latest);
                setBaseline(stage.latest);
                setStage(null);
              }}
            >
              {t.staleReload}
            </button>
            <button
              type="button"
              onClick={() => {
                setBaseline(stage.latest);
                send(rows);
              }}
            >
              {t.staleOverwrite}
            </button>
          </p>
        </div>
      ) : null}
      {stage?.kind === "selfAdmin" ? (
        <div role="alertdialog" aria-label={t.selfAdminTitle} className="conflict">
          <p>
            <strong>{t.selfAdminTitle}</strong>
          </p>
          <p>{t.selfAdminBody}</p>
          <p className="form-actions">
            <button type="button" onClick={() => setStage(null)}>
              {t.cancel}
            </button>
            <button type="button" onClick={() => send(rows, true)}>
              {t.selfAdminConfirm}
            </button>
          </p>
        </div>
      ) : null}
      <p className="form-actions">
        <button type="button" onClick={() => void onSave()} disabled={busy || put.isPending}>
          {t.save}
        </button>
      </p>
      {error ? (
        <p role="alert" className="state-error">
          {t.saveFailed}
          {reason ? `: ${reason}` : ""}
        </p>
      ) : null}
      {done && !error ? <p role="status">{t.saved}</p> : null}
    </div>
  );
}
