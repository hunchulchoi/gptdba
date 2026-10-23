import { useState } from "react";
import type { SensitiveDecisionsResultDto, SensitiveDecisionsWriteDto } from "@gptdba/core";
import { sensitiveCategoryLabels, sensitiveMessages as t } from "../../i18n/messages";
import { useSensitiveDecisions } from "../../sensitiveQueries";

export const categoryLabel = (c: string): string => sensitiveCategoryLabels[c] ?? c;

export function ConfirmedBadge({ category }: { category: string }) {
  return (
    <span className="badge badge-pii" title={t.badgeTitle}>
      {t.badgeConfirmed(categoryLabel(category))}
    </span>
  );
}

/** Dashed badge for an undecided candidate; editors get quick 확정/제외 buttons that write one decision. */
export function CandidateMark({ cid, oid, columnId, name, category, version, canEdit }: { cid: string; oid: string; columnId: string; name: string; category: string; version: number | null; canEdit: boolean }) {
  const write = useSensitiveDecisions(cid);
  const [error, setError] = useState<string | null>(null);
  const send = (decision: "confirm" | "dismiss") => {
    setError(null);
    write.mutate(
      { items: [{ objectId: oid, columnId, decision, category: category as never, expectedVersion: version }] },
      {
        onSuccess: (r) => setError(failureText(r, [{ columnId, name }])),
        onError: () => setError(t.requestFailed),
      },
    );
  };
  return (
    <>
      <span className="badge badge-candidate">{t.badgeCandidate(categoryLabel(category))}</span>
      {canEdit ? (
        <>
          {" "}
          <button type="button" aria-label={t.quickConfirm(name)} disabled={write.isPending} onClick={() => send("confirm")}>
            {t.quickConfirmText}
          </button>{" "}
          <button type="button" aria-label={t.quickDismiss(name)} disabled={write.isPending} onClick={() => send("dismiss")}>
            {t.quickDismissText}
          </button>
        </>
      ) : null}
      {error ? (
        <span role="alert" className="state-error">
          {" "}
          {error}
        </span>
      ) : null}
    </>
  );
}

export function failureMessage(code: string | undefined): string {
  return code === "VERSION_CONFLICT" ? t.versionConflict : t.failedGeneric(code);
}

/** The failures of a decisions result as one line each; null when everything succeeded. */
export function failureText(r: SensitiveDecisionsResultDto, cols: { columnId: string; name: string }[]): string | null {
  const bad = r.results.filter((x) => !x.ok);
  if (bad.length === 0) return null;
  return bad.map((x) => t.failure(cols.find((c) => c.columnId === x.columnId)?.name ?? x.columnId, failureMessage(x.code))).join(" / ");
}

export type { SensitiveDecisionsWriteDto };
