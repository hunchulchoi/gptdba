import { Link } from "react-router";
import type { ClassificationDecision, ClassificationStatus } from "@gptdba/core";
import { classificationMessages as t, classificationRoleLabels } from "../../i18n/messages";
import { urls } from "../../lib/urls";

export const roleLabel = (role: string | null): string => (role === null ? t.none : (classificationRoleLabels[role] ?? role));

export function StatusBadge({ status }: { status: ClassificationStatus }) {
  return <span className={`badge badge-cls-${status}`}>{t.status[status] ?? status}</span>;
}

/** Visually distinct from the recommendation's status badge: filled. */
export function DecisionBadge({ decision }: { decision: ClassificationDecision }) {
  return <span className={`badge badge-decision badge-decision-${decision}`}>{t.decision[decision] ?? decision}</span>;
}

const shortId = (id: string) => id.replace(/^[a-z_]+:/, "");

/** Human text for an evidence key (`column:X`, `ref:<objectId>`, `stmt:<unit>#<n>`, `comment:<unit>#<n>`). */
export function EvidenceItem({ cid, k, col }: { cid: string; k: string; col: string | undefined }) {
  const i = k.indexOf(":");
  const kind = i < 0 ? k : k.slice(0, i);
  const rest = i < 0 ? "" : k.slice(i + 1);
  if (kind === "column" && rest) return <>{t.evidenceColumn(rest)}</>;
  if (kind === "ref" && rest) return <Link to={urls.object(cid, rest, col)}>{shortId(rest)}</Link>;
  if ((kind === "stmt" || kind === "comment") && rest) {
    const n = /#(\d+)$/.exec(rest);
    if (n) {
      return <>{kind === "stmt" ? t.evidenceStmt(Number(n[1])) : t.evidenceCommentN(Number(n[1]))}</>;
    }
  }
  if (k === "comment") return <>{t.evidenceComment}</>;
  return <>{k}</>;
}

export const percent = (c: number | null): string => (c === null ? "-" : `${Math.round(c * 100)}%`);
export const localTime = (iso: string): string => new Date(iso).toLocaleString("ko-KR");
