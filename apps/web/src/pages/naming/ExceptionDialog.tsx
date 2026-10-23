import { useEffect, useId, useRef, useState } from "react";
import { namingMessages as t } from "../../i18n/messages";

export const REASON_MAX = 500;

export function ExceptionDialog({ count, busy, failed, onSubmit, onCancel }: { count: number; busy: boolean; failed: boolean; onSubmit: (reason: string) => void; onCancel: () => void }) {
  const id = useId();
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const [reason, setReason] = useState("");
  const trimmed = reason.trim();
  return (
    <div className="dialog-backdrop" onKeyDown={(e) => e.key === "Escape" && !busy && onCancel()}>
      <form
        className="dialog card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        onSubmit={(e) => {
          e.preventDefault();
          if (trimmed !== "") onSubmit(trimmed);
        }}
      >
        <h2 id={`${id}-title`}>
          {t.approveTitle} ({count})
        </h2>
        <p>
          <label>
            {t.reason}
            <br />
            <textarea ref={ref} required rows={4} maxLength={REASON_MAX} value={reason} onChange={(e) => setReason(e.target.value)} style={{ width: "100%" }} />
          </label>
          <span className="muted">
            {t.reasonHint} ({reason.length}/{REASON_MAX})
          </span>
        </p>
        {failed ? (
          <p role="alert" className="state-error">
            {t.failed}
          </p>
        ) : null}
        <p className="form-actions">
          <button type="submit" disabled={busy || trimmed === ""}>
            {t.submitApprove}
          </button>
          <button type="button" onClick={onCancel}>
            {t.cancel}
          </button>
        </p>
      </form>
    </div>
  );
}
