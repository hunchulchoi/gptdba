import { useState } from "react";
import type { ClassificationSettingsDto, ClassificationStage } from "@gptdba/core";
import { Loading, QueryError } from "../../components/QueryError";
import { useClassificationPause, useClassificationRetry, useClassificationSettings, useClassificationSettingsWrite } from "../../classificationQueries";
import { adminMessages, classificationMessages as t } from "../../i18n/messages";
import { reasonOf } from "./errors";
import { ClassificationUsagePanel } from "./ClassificationUsagePanel";

const STAGES: ClassificationStage[] = [1, 2, 3];

export function classificationErrorText(code: string): string {
  if (code === "AUTHENTICATION_FAILED") return t.errAuth;
  if (code === "RATE_LIMITED") return t.errRate;
  if (code === "TIMEOUT") return t.errTimeout;
  return t.errGeneric(code);
}

export function ClassificationTab({ cid }: { cid: string }) {
  const query = useClassificationSettings(cid);
  if (query.isPending) return <Loading />;
  if (query.isError) return <QueryError error={query.error} onRetry={() => void query.refetch()} />;
  return <Panel cid={cid} status={query.data} />;
}

/** What is sent up to (and including) `stage`, or only the part added after `from`. */
function sentFor(stage: ClassificationStage, from = 0): string[] {
  return STAGES.filter((s) => s <= stage && s > from).flatMap((s) => t.sentByStage[s]);
}

type Confirm = { kind: "enable" | "widen"; stage: ClassificationStage } | { kind: "disable" } | null;

function Panel({ cid, status }: { cid: string; status: ClassificationSettingsDto }) {
  const write = useClassificationSettingsWrite(cid);
  const retry = useClassificationRetry(cid);
  const pause = useClassificationPause(cid);
  const [chosen, setChosen] = useState<ClassificationStage>(status.maxStage);
  const [confirm, setConfirm] = useState<Confirm>(null);
  if (!status.available) {
    return <p className="state muted">{t.unavailable}</p>;
  }
  const { counts } = status;
  const classified = counts.eligible - counts.pending;
  const percent = counts.eligible > 0 ? Math.max(0, Math.min(100, Math.floor((classified / counts.eligible) * 100))) : 0;
  const reason = reasonOf(write.error);
  const apply = (body: { enabled: boolean; maxStage?: ClassificationStage }) => write.mutate(body, { onSuccess: () => setConfirm(null) });
  const pickStage = (stage: ClassificationStage) => {
    if (!status.enabled) {
      setChosen(stage);
      return;
    }
    if (stage > status.maxStage) {
      setConfirm({ kind: "widen", stage });
    } else if (stage < status.maxStage) {
      apply({ enabled: true, maxStage: stage });
    }
  };
  const shownStage = status.enabled ? status.maxStage : chosen;
  return (
    <div>
      <p className="muted">{t.intro}</p>
      <section className="card">
        <h2>{status.enabled ? t.stateOn : t.stateOff}</h2>
        {status.enabled && status.approvedBy ? <p className="muted">{t.approved(status.approvedBy, status.approvedAt ? new Date(status.approvedAt).toLocaleString("ko-KR") : "")}</p> : null}
        <fieldset>
          <legend>{t.stageLabel}</legend>
          {STAGES.map((s) => (
            <label key={s} className="radio-row">
              <input type="radio" name="classification-stage" value={s} checked={shownStage === s} disabled={s > status.serverMaxStage || write.isPending} onChange={() => pickStage(s)} />{" "}
              {t.stageNames[s]}
              {s > status.serverMaxStage ? <span className="muted"> ({t.stageBeyondServer})</span> : null}
            </label>
          ))}
        </fieldset>
        {status.enabled && status.paused ? <p role="status" className="state-error">{t.pausedLine}</p> : null}
        {status.enabled && status.held + (status.lastHold ? 1 : 0) > 0 ? <p className="muted">{t.heldLine(status.held, status.lastHold?.reason ?? null)}</p> : null}
        <p>
          {status.enabled ? (
            <>
              <button type="button" onClick={() => pause.mutate(!status.paused)} disabled={pause.isPending}>
                {status.paused ? t.resume : t.pause}
              </button>{" "}
              <button type="button" onClick={() => setConfirm({ kind: "disable" })}>
                {t.disable}
              </button>
            </>
          ) : (
            <button type="button" onClick={() => setConfirm({ kind: "enable", stage: chosen })}>
              {t.enable}
            </button>
          )}
        </p>
      </section>
      {status.enabled ? (
        <section className="card">
          <h2>{t.progress}</h2>
          <div className="progress" role="progressbar" aria-label={t.progress} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
            <div className="progress-fill" style={{ width: `${percent}%` }} />
          </div>
          <ul className="plain semantic-counts">
            <li>{t.eligible} {counts.eligible}</li>
            <li>{t.recommended} {counts.recommended}</li>
            <li>{t.needsReview} {counts.needsReview}</li>
            <li>{t.unclassified} {counts.unclassified}</li>
            <li>{t.failed} {counts.failed}</li>
            <li>{t.pending} {counts.pending}</li>
            <li>{t.requested} {counts.requested}</li>
            <li>{t.accepted} {counts.accepted}</li>
            <li>{t.modified} {counts.modified}</li>
            <li>{t.rejected} {counts.rejected}</li>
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
              {classificationErrorText(status.lastError)}
            </p>
          ) : null}
        </section>
      ) : null}
      {pause.isError ? (
        <p role="alert" className="state-error">
          {t.pauseFailed}
        </p>
      ) : null}
      {status.enabled ? <ClassificationUsagePanel cid={cid} busy={counts.pending + counts.requested > 0 && !status.paused} /> : null}
      {write.isError ? (
        <p role="alert" className="state-error">
          {t.toggleFailed}
          {reason ? `: ${reason}` : ""}
        </p>
      ) : null}
      {confirm && confirm.kind !== "disable" ? (
        <div className="dialog-backdrop">
          <div className="dialog card" role="dialog" aria-modal="true" aria-label={confirm.kind === "enable" ? t.enableTitle : t.widenTitle}>
            <h2>{confirm.kind === "enable" ? t.enableTitle : t.widenTitle}</h2>
            {confirm.kind === "widen" ? <p>{t.widenBody(confirm.stage)}</p> : <p>{t.stageNames[confirm.stage]}</p>}
            <h3>{t.sentTitle}</h3>
            <ul>{sentFor(confirm.stage, confirm.kind === "widen" ? status.maxStage : 0).map((x) => <li key={x}>{x}</li>)}</ul>
            <h3>{t.neverTitle}</h3>
            <ul>{t.never.map((x) => <li key={x}>{x}</li>)}</ul>
            <p>{t.destination(status.destination ?? "-")}</p>
            <p>{t.model(status.model ?? "-")}</p>
            <p className="form-actions">
              <button type="button" onClick={() => apply({ enabled: true, maxStage: confirm.stage })} disabled={write.isPending}>
                {confirm.kind === "enable" ? t.enableConfirm : t.widenConfirm}
              </button>
              <button type="button" onClick={() => setConfirm(null)}>
                {adminMessages.cancel}
              </button>
            </p>
          </div>
        </div>
      ) : null}
      {confirm?.kind === "disable" ? (
        <div className="dialog-backdrop">
          <div className="dialog card" role="dialog" aria-modal="true" aria-label={t.disableTitle}>
            <h2>{t.disableTitle}</h2>
            <p>{t.disableBody}</p>
            <p className="form-actions">
              <button type="button" onClick={() => apply({ enabled: false })} disabled={write.isPending}>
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
