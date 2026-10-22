import { useState } from "react";
import { messages } from "../../i18n/messages";

export function NameForm({ initial, submitLabel, busy, onSubmit, onCancel }: { initial: string; submitLabel: string; busy: boolean; onSubmit: (name: string) => void; onCancel: () => void }) {
  const [name, setName] = useState(initial);
  return (
    <form
      className="erd-nameform"
      onSubmit={(e) => {
        e.preventDefault();
        if (name.trim() !== "") {
          onSubmit(name.trim());
        }
      }}
    >
      <label>
        {messages.erdDiagramName} <input aria-label={messages.erdDiagramName} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
      </label>{" "}
      <button type="submit" disabled={busy || name.trim() === ""}>
        {submitLabel}
      </button>{" "}
      <button type="button" onClick={onCancel}>
        {messages.cancel}
      </button>
    </form>
  );
}
