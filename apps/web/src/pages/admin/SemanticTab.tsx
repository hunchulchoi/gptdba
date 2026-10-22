import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { SemanticStatusDto } from "@gptdba/core";
import { Loading, QueryError } from "../../components/QueryError";
import { useEnv } from "../../context";
import { semanticMessages as t, adminMessages } from "../../i18n/messages";
import { useSemanticStatus } from "../../adminQueries";
import { reasonOf } from "./errors";

/** Korean text for the pipeline's last failure code. */
export function lastErrorText(code: string): string {
  if (code === "AUTHENTICATION_FAILED") return t.errAuth;
  if (code === "RATE_LIMITED") return t.errRate;
  if (code === "TIMEOUT") return t.errTimeout;
  return t.errGeneric(code);
}

export function SemanticTab({ cid }: { cid: string }) {
  const query = useSemanticStatus(cid);
  if (query.isPending) return <Loading />;
  if (query.isError) return <QueryError error={query.error} onRetry={() => void query.refetch()} />;
  return <Panel cid={cid} status={query.data} />;
}

function Panel({ cid, status }: { cid: string; status: SemanticStatusDto }) {
  const { api } = useEnv();
  const client = useQueryClient();
  const [confirm, setConfirm] = useState<"enable" | "disable" | null>(null);
  const toggle = useMutation({
    mutationFn: (enabled: boolean) => api.putSemantic(cid, { enabled }),
    onSuccess: async () => {
      setConfirm(null);
      await client.invalidateQueries({ queryKey: ["conn", cid] });
    },
  });
  const retry = useMutation({
    mutationFn: () => api.retrySemantic(cid),
    onSuccess: () => client.invalidateQueries({ queryKey: ["conn", cid, "semantic"] }),
  });
  if (!status.available) {
    return <p className="state muted">{t.unavailable}</p>;
  }
  const { counts } = status;
  const percent = counts.documents > 0 ? Math.floor((counts.ready / counts.documents) * 100) : 0;
  const reason = reasonOf(toggle.error);
  return (
    <div>
      <p className="muted">{t.intro}</p>
      <section className="card">
        <h2>{status.enabled ? t.stateOn : t.stateOff}</h2>
        {status.enabled && status.approvedBy ? <p className="muted">{t.approved(status.approvedBy, status.approvedAt ? new Date(status.approvedAt).toLocaleString("ko-KR") : "")}</p> : null}
        {status.enabled ? (
          <button type="button" onClick={() => setConfirm("disable")}>
            {t.disable}
          </button>
        ) : (
          <button type="button" onClick={() => setConfirm("enable")}>
            {t.enable}
          </button>
        )}
      </section>
      {status.enabled ? (
        <section className="card">
          <h2>{t.progress}</h2>
          <div className="progress" role="progressbar" aria-label={t.progress} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <div className="progress-fill" style={{ width: `${percent}%` }} />
          </div>
          <ul className="plain semantic-counts">
            <li>{t.documents} {counts.documents}</li>
            <li>{t.ready} {counts.ready}</li>
            <li>{t.pending} {counts.pending}</li>
            <li>{t.failed} {counts.failed}</li>
            <li>{t.stale} {counts.stale}</li>
          </ul>
          {counts.failed > 0 ? (
            <p>
              <button type="button" onClick={() => retry.mutate()} disabled={retry.isPending}>
                {t.retryFailed}
              </button>
            </p>
          ) : null}
          {retry.isError ? (
            <p role="alert" className="state-error">
              {t.toggleFailed}
            </p>
          ) : null}
          {status.lastError ? (
            <p role="alert" className="state-error">
              {lastErrorText(status.lastError)}
            </p>
          ) : null}
        </section>
      ) : null}
      {toggle.isError ? (
        <p role="alert" className="state-error">
          {t.toggleFailed}
          {reason ? `: ${reason}` : ""}
        </p>
      ) : null}
      {confirm === "enable" ? (
        <div className="dialog-backdrop">
          <div className="dialog card" role="dialog" aria-modal="true" aria-label={t.enableTitle}>
            <h2>{t.enableTitle}</h2>
            <h3>{t.sentTitle}</h3>
            <ul>{t.sent.map((x) => <li key={x}>{x}</li>)}</ul>
            <h3>{t.neverTitle}</h3>
            <ul>{t.never.map((x) => <li key={x}>{x}</li>)}</ul>
            <p>{t.destination(status.destination ?? "-")}</p>
            <p>{t.model(status.model ?? "-")}</p>
            <p className="form-actions">
              <button type="button" onClick={() => toggle.mutate(true)} disabled={toggle.isPending}>
                {t.enableConfirm}
              </button>
              <button type="button" onClick={() => setConfirm(null)}>
                {adminMessages.cancel}
              </button>
            </p>
          </div>
        </div>
      ) : null}
      {confirm === "disable" ? (
        <div className="dialog-backdrop">
          <div className="dialog card" role="dialog" aria-modal="true" aria-label={t.disableTitle}>
            <h2>{t.disableTitle}</h2>
            <p>{t.disableBody}</p>
            <p className="form-actions">
              <button type="button" onClick={() => toggle.mutate(false)} disabled={toggle.isPending}>
                {t.disableConfirm}
              </button>
              <button type="button" onClick={() => setConfirm(null)}>
                {adminMessages.cancel}
              </button>
            </p>
          </div>
        </div>
      ) : null}
    </div>
  );
}
