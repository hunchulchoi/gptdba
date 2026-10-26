import { useState } from "react";
import { Link } from "react-router";
import type { ClassificationRole, ClassificationStage, ObjectClassificationDto } from "@gptdba/core";
import { ApiRequestError } from "../../api/http";
import { useClassificationSettings, useDecideClassification, useObjectClassification, useRequestClassification } from "../../classificationQueries";
import { classificationMessages as t, classificationRoleLabels } from "../../i18n/messages";
import { levelAtLeast } from "../../lib/levels";
import { urls } from "../../lib/urls";
import { useLevel } from "../../queries";
import { DecisionBadge, EvidenceItem, localTime, percent, roleLabel, StatusBadge } from "./classificationParts";

const ROLES = Object.keys(classificationRoleLabels) as ClassificationRole[];

/** "AI 추천" card on the object overview (GPTWEB-33). */
export function ClassificationCard({ cid, oid, col, canEdit, teamComment }: { cid: string; oid: string; col: string | undefined; canEdit: boolean; teamComment: string | undefined }) {
  const level = useLevel(cid);
  const settings = useClassificationSettings(cid);
  const query = useObjectClassification(cid, oid);
  if (!query.data || !settings.data) return null;
  const data = query.data;
  const s = settings.data;
  if (!s.available && !data.recommendation) return null;
  if (!data.enabled && !data.recommendation) {
    return levelAtLeast(level, "admin") && s.available ? (
      <p className="muted">
        <Link to={urls.settings(cid, "classification")}>{t.cardEnableLink}</Link>
      </p>
    ) : null;
  }
  return <Card cid={cid} oid={oid} col={col} data={data} maxStage={s.maxStage} canEdit={canEdit} teamComment={teamComment} />;
}

function Card({ cid, oid, col, data, maxStage, canEdit, teamComment }: { cid: string; oid: string; col: string | undefined; data: ObjectClassificationDto; maxStage: ClassificationStage; canEdit: boolean; teamComment: string | undefined }) {
  const rec = data.recommendation;
  const decide = useDecideClassification(cid, oid);
  const request = useRequestClassification(cid, oid);
  const [editing, setEditing] = useState(false);
  const [conflict, setConflict] = useState(false);
  const act = canEdit && data.enabled && rec !== undefined && rec.classifiedAt !== null;
  const empty = rec ? rec.business === null && rec.role === null && rec.tags.length === 0 : true;
  const send = (body: Parameters<typeof decide.mutate>[0]) => {
    setConflict(false);
    decide.mutate(body, {
      onSuccess: () => setEditing(false),
      onError: (e) => {
        if (e instanceof ApiRequestError && e.status === 409) setConflict(true);
      },
    });
  };
  const waiting = rec?.requestedStage != null;
  const evidenceIsSource = (rec?.evidence ?? []).some((k) => k.startsWith("stmt:") || k.startsWith("comment:"));
  return (
    <section className="card classification-card" aria-label={t.cardTitle}>
      <h2>
        {t.cardTitle}
        {!data.enabled ? <span className="badge badge-off"> {t.cardOffBadge}</span> : null}
      </h2>
      {!rec && data.withheld ? <p className="state muted">{t.cardWithheld}</p> : null}
      {(!rec && !data.withheld) || rec?.status === "pending" ? (
        <p className="state muted">
          {rec ? <StatusBadge status="pending" /> : null} {t.cardWaiting}
        </p>
      ) : null}
      {rec?.holdReason ? <p className="muted">{t.cardHold(rec.holdReason)}</p> : null}
      {rec && rec.status !== "pending" ? (
        <>
          <p>
            <StatusBadge status={rec.status} />
            {data.hasNewerRecommendation ? <span className="badge badge-newer"> {t.newerRecommendation}</span> : null}
          </p>
          {rec.status === "failed" ? <p className="state-error">{t.cardFailedLine(rec.errorCode ?? "-")}</p> : null}
          <dl className="props">
            <dt>{t.business}</dt>
            <dd>{rec.business ?? t.none}</dd>
            <dt>{t.role}</dt>
            <dd>{roleLabel(rec.role)}</dd>
            <dt>{t.tags}</dt>
            <dd>
              {rec.tags.length > 0 ? (
                <ul className="tags">
                  {rec.tags.map((x) => (
                    <li key={x} className="badge">
                      {x}
                    </li>
                  ))}
                </ul>
              ) : (
                t.none
              )}
            </dd>
            <dt>{t.summary}</dt>
            <dd>{rec.summary || t.none}</dd>
            <dt>{t.confidence}</dt>
            <dd>{percent(rec.confidence)}</dd>
            <dt>{t.stage}</dt>
            <dd>{t.stageShort[rec.stage]}</dd>
            <dt>{t.modelLabel}</dt>
            <dd>{rec.model}</dd>
          </dl>
          {data.hasNewerRecommendation ? <p className="muted">{t.newerHint}</p> : null}
          {rec.evidence.length > 0 ? (
            <details>
              <summary>{t.evidence(rec.evidence.length)}</summary>
              <ul className="plain">
                {rec.evidence.map((k) => (
                  <li key={k}>
                    <EvidenceItem cid={cid} k={k} col={col} />
                  </li>
                ))}
              </ul>
              {evidenceIsSource ? (
                <p>
                  <Link to={urls.objectEvidence(cid, oid, col)}>{t.evidenceLink}</Link>
                </p>
              ) : null}
            </details>
          ) : null}
        </>
      ) : null}
      {waiting && rec?.requestedStage ? <p className="muted">{t.requestedLine(rec.requestedStage)}</p> : null}
      {data.decision ? (
        <div className="classification-decision" role="group" aria-label={t.decisionTitle}>
          <h3>{t.decisionTitle}</h3>
          <p>
            <DecisionBadge decision={data.decision.decision} /> <span className="muted">{t.decisionBy(data.decision.decidedBy, localTime(data.decision.decidedAt))}</span>
          </p>
          {data.decision.values ? (
            <p>
              {data.decision.values.business ?? t.none} / {roleLabel(data.decision.values.role)}
              {data.decision.values.tags.length > 0 ? ` / ${data.decision.values.tags.join(", ")}` : ""}
            </p>
          ) : null}
        </div>
      ) : null}
      {act && rec && !editing ? (
        <p className="form-actions">
          <button type="button" disabled={decide.isPending || empty} onClick={() => send({ decision: "accepted", expectedVersion: data.version })}>
            {t.accept}
          </button>
          <button type="button" disabled={decide.isPending} onClick={() => setEditing(true)}>
            {t.modify}
          </button>
          <button type="button" disabled={decide.isPending} onClick={() => send({ decision: "rejected", expectedVersion: data.version })}>
            {t.reject}
          </button>
        </p>
      ) : null}
      {act && rec && editing ? (
        <ModifyForm
          rec={rec}
          teamCommentEmpty={!teamComment}
          pending={decide.isPending}
          onCancel={() => setEditing(false)}
          onSubmit={(values, applySummary) => send({ decision: "modified", values, ...(applySummary ? { applySummary: true } : {}), expectedVersion: data.version })}
        />
      ) : null}
      {canEdit && data.enabled && rec ? (
        <p className="form-actions">
          <button type="button" disabled={maxStage < 2 || request.isPending || waiting} onClick={() => request.mutate(2)}>
            {t.stage2}
          </button>
          {maxStage === 3 ? (
            <button type="button" disabled={request.isPending || waiting} onClick={() => request.mutate(3)}>
              {t.stage3}
            </button>
          ) : null}
        </p>
      ) : null}
      {conflict ? (
        <p role="alert" className="state-error">
          {t.conflict}
        </p>
      ) : null}
      {decide.isError && !conflict ? (
        <p role="alert" className="state-error">
          {t.actionFailed}
        </p>
      ) : null}
      {request.isError ? (
        <p role="alert" className="state-error">
          {t.requestFailed}
        </p>
      ) : null}
    </section>
  );
}

function ModifyForm({ rec, teamCommentEmpty, pending, onSubmit, onCancel }: { rec: NonNullable<ObjectClassificationDto["recommendation"]>; teamCommentEmpty: boolean; pending: boolean; onSubmit: (v: { business: string | null; role: ClassificationRole | null; tags: string[]; summary: string }, applySummary: boolean) => void; onCancel: () => void }) {
  const [business, setBusiness] = useState(rec.business ?? "");
  const [role, setRole] = useState<string>(rec.role ?? "");
  const [tags, setTags] = useState(rec.tags.join(", "));
  const [summary, setSummary] = useState(rec.summary);
  const [apply, setApply] = useState(false);
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const list = [...new Set(tags.split(",").map((x) => x.trim()).filter((x) => x !== ""))];
    onSubmit({ business: business.trim() === "" ? null : business.trim(), role: role === "" ? null : (role as ClassificationRole), tags: list, summary: summary.trim() }, apply && teamCommentEmpty && summary.trim() !== "");
  };
  return (
    <form onSubmit={submit} className="stack">
      <label>
        {t.formBusiness} <input value={business} maxLength={200} onChange={(e) => setBusiness(e.target.value)} />
      </label>
      <label>
        {t.formRole}{" "}
        <select value={role} onChange={(e) => setRole(e.target.value)}>
          <option value="">{t.formRoleNone}</option>
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {classificationRoleLabels[r]}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t.formTags} <input value={tags} onChange={(e) => setTags(e.target.value)} />
      </label>
      <label>
        {t.formSummary} <textarea value={summary} maxLength={1000} onChange={(e) => setSummary(e.target.value)} />
      </label>
      <label>
        <input type="checkbox" checked={apply && teamCommentEmpty} disabled={!teamCommentEmpty} onChange={(e) => setApply(e.target.checked)} /> {t.applySummary}
        {!teamCommentEmpty ? <span className="muted"> ({t.applySummaryHint})</span> : null}
      </label>
      <p className="form-actions">
        <button type="submit" disabled={pending}>
          {t.save}
        </button>
        <button type="button" onClick={onCancel}>
          {t.cancel}
        </button>
      </p>
    </form>
  );
}
