import { Link } from "react-router";
import { ApiRequestError } from "../../api/http";
import type { EvidenceReferenceDto, EvidenceUnitDto, SourceEvidenceDto } from "@gptdba/core";
import { Loading, QueryError } from "../../components/QueryError";
import { evidenceMessages as t } from "../../i18n/messages";
import { urls } from "../../lib/urls";
import { useEvidence, useExtractEvidence } from "../../evidenceQueries";

export function evidenceErrorMessage(error: unknown): string {
  return error instanceof ApiRequestError && error.code === "BUSY" ? t.busy : t.failed;
}

const refName = (id: string) => id.replace(/^[a-z_]+:/, "");

/** "소스 근거" below the dependency lists (GPTWEB-32). */
export function EvidenceSection({ cid, oid, col }: { cid: string; oid: string; col: string | undefined }) {
  const q = useEvidence(cid, oid);
  const extract = useExtractEvidence(cid, oid);
  const evidence = q.data?.evidence;
  const button = (
    <button type="button" disabled={extract.isPending} onClick={() => extract.mutate()}>
      {extract.isPending ? t.extracting : evidence ? t.reextract : t.extract}
    </button>
  );
  return (
    <section aria-label={t.title} id="evidence">
      <h2>{t.title}</h2>
      {q.isPending ? <Loading /> : q.isError ? <QueryError error={q.error} onRetry={() => void q.refetch()} /> : null}
      {q.data && !evidence ? <p className="state muted">{t.none}</p> : null}
      {q.data && evidence ? (
        <p>
          <span className={evidence.status === "complete" ? "badge badge-succeeded" : evidence.status === "failed" ? "badge badge-failed" : "badge"}>{t.status[evidence.status] ?? evidence.status}</span>
          {evidence.errorCode ? <span className="muted"> {evidence.errorCode}</span> : null}
          {q.data.extractedAt ? (
            <span className="muted">
              {" "}
              {t.extractedAt} <time dateTime={q.data.extractedAt}>{new Date(q.data.extractedAt).toLocaleString("ko-KR")}</time>
            </span>
          ) : null}{" "}
          {q.data.stale ? (
            <span className="badge badge-stale" title={t.staleTitle}>
              {t.stale}
            </span>
          ) : null}{" "}
          <span className="muted">{t.redactions(evidence.redactions)}</span>
        </p>
      ) : null}
      {q.data ? <p>{button}</p> : null}
      {extract.isError ? (
        <p role="alert" className="state state-error">
          {evidenceErrorMessage(extract.error)}
        </p>
      ) : null}
      {evidence ? <Units evidence={evidence} cid={cid} col={col} /> : null}
    </section>
  );
}

function Units({ evidence, cid, col }: { evidence: SourceEvidenceDto; cid: string; col: string | undefined }) {
  if (evidence.units.length === 0) {
    return null;
  }
  return (
    <div>
      {evidence.units.map((u, i) => (
        <Unit key={`${u.name}|${u.startLine}|${i}`} unit={u} cid={cid} col={col} />
      ))}
    </div>
  );
}

function Unit({ unit, cid, col }: { unit: EvidenceUnitDto; cid: string; col: string | undefined }) {
  return (
    <div className="evidence-unit" role="group" aria-label={`${t.unit} ${unit.name}`}>
      <h3>
        {unit.name} <span className="muted">{t.lines(unit.startLine, unit.endLine)}</span>
      </h3>
      {unit.truncated ? <p className="state muted">{t.unitTruncated}</p> : null}
      {unit.dynamicSqlLines.length > 0 ? (
        <p className="state evidence-warn" role="note">
          {t.dynamicSql} ({unit.dynamicSqlLines.map(t.line).join(", ")})
        </p>
      ) : null}
      {unit.references.length > 0 ? (
        <>
          <h4>{t.references}</h4>
          <ul className="plain">
            {unit.references.map((r) => (
              <Reference key={r.objectId} r={r} cid={cid} col={col} />
            ))}
          </ul>
        </>
      ) : null}
      {unit.statements.length > 0 ? (
        <>
          <h4>{t.statements}</h4>
          <ul className="plain">
            {unit.statements.map((s, i) => (
              <li key={`${s.line}|${i}`}>
                <span className="badge">{s.kind.toUpperCase()}</span> <span className="muted">{t.line(s.line)}</span> <code className="evidence-snippet">{s.snippet}</code>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {unit.comments.length > 0 ? (
        <>
          <h4>{t.comments}</h4>
          <ul className="plain">
            {unit.comments.map((c, i) => (
              <li key={`${c.line}|${i}`}>
                <span className="muted">{t.line(c.line)}</span> {c.text}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

function Reference({ r, cid, col }: { r: EvidenceReferenceDto; cid: string; col: string | undefined }) {
  return (
    <li>
      <Link to={urls.object(cid, r.objectId, col)}>{refName(r.objectId)}</Link>
      {r.estimated ? (
        <>
          {" "}
          <span className="badge badge-guess" title={t.estimatedTitle}>
            {t.estimated}
          </span>
        </>
      ) : null}
      {r.lines.length > 0 ? <span className="muted"> {r.lines.map(t.line).join(", ")}</span> : null}
    </li>
  );
}
