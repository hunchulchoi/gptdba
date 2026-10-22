import { messages } from "../../i18n/messages";

export interface ConflictRow {
  label: string;
  mine: string;
  current: string;
}

/** 409 VERSION_CONFLICT: my input next to the server's current value, and the two ways out. */
export function ConflictPanel({ rows, onUseCurrent, onOverwrite, busy, overwriteLabel = messages.conflictOverwrite }: { rows: ConflictRow[]; onUseCurrent: () => void; onOverwrite: () => void; busy: boolean; overwriteLabel?: string }) {
  return (
    <div role="alert" className="conflict">
      <p>
        <strong>{messages.conflictTitle}</strong>
      </p>
      <table className="grid">
        <thead>
          <tr>
            <th>{messages.conflictField}</th>
            <th>{messages.conflictMine}</th>
            <th>{messages.conflictCurrent}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.label}>
              <th scope="row">{r.label}</th>
              <td data-side="mine">{r.mine}</td>
              <td data-side="current">{r.current}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="form-actions">
        <button type="button" onClick={onUseCurrent} disabled={busy}>
          {messages.conflictLoadCurrent}
        </button>
        <button type="button" onClick={onOverwrite} disabled={busy}>
          {overwriteLabel}
        </button>
      </p>
    </div>
  );
}

export const textOf = (v: unknown): string => (Array.isArray(v) ? v.join(", ") : v === undefined || v === null ? "" : typeof v === "boolean" ? (v ? messages.yes : messages.no) : String(v));
