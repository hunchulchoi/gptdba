import { useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import type { ObjectOverlayDto, ObjectOverlayWriteDto } from "@gptdba/core";
import { messages, usageLabels } from "../../i18n/messages";
import { conflictOf, errorText, refreshOverlayData, useSaveObjectOverlay, useTags, type ConflictInfo } from "../../overlayQueries";
import { ConflictPanel, textOf } from "./ConflictPanel";

const USAGE = ["active", "inactive", "temporary"] as const;
const same = (a: string[], b: string[]) => a.length === b.length && a.every((t, i) => t === b[i]);

/** In-place editor for the team description, memo, tags and usage status of one object. */
export function ObjectOverlayEditor({ cid, oid, overlay: latest, onDone }: { cid: string; oid: string; overlay: ObjectOverlayDto | null; onDone: () => void }) {
  const client = useQueryClient();
  // Frozen when editing begins: a refetch must not move the version (or the diff baseline) under the draft.
  const [overlay] = useState(latest);
  const [comment, setComment] = useState(overlay?.comment ?? "");
  const [note, setNote] = useState(overlay?.note ?? "");
  const [tags, setTags] = useState<string[]>(overlay?.tags ?? []);
  const [usage, setUsage] = useState<string>(overlay?.usageStatus ?? "");
  const [tagText, setTagText] = useState("");
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const save = useSaveObjectOverlay(cid, oid);
  const suggestions = useTags(cid).data?.tags ?? [];
  const listId = useId();

  /** Only the changed fields are sent (an untouched auto usage status must not turn manual). */
  const bodyFor = (expectedVersion: number | null, recreate = false): ObjectOverlayWriteDto => {
    const body: ObjectOverlayWriteDto = { expectedVersion };
    // Re-creating after the overlay vanished: nothing exists to keep, so every draft field is sent.
    if (recreate || comment !== (overlay?.comment ?? "")) body.comment = comment;
    if (recreate || note !== (overlay?.note ?? "")) body.note = note;
    if (recreate || !same(tags, overlay?.tags ?? [])) body.tags = tags;
    if (usage !== "" && (recreate || usage !== (overlay?.usageStatus ?? ""))) body.usageStatus = usage as (typeof USAGE)[number];
    return body;
  };
  const changed = Object.keys(bodyFor(null)).length > 1;

  const submit = (expectedVersion: number | null, recreate = false) => {
    setError(null);
    save.mutate(bodyFor(expectedVersion, recreate), {
      onSuccess: onDone,
      onError: (e) => {
        const c = conflictOf(e);
        if (c) {
          setConflict(c);
        } else {
          setError(errorText(e, messages.saveFailed));
        }
      },
    });
  };

  const addTag = () => {
    const t = tagText.trim();
    if (t !== "" && !tags.some((x) => x.toLowerCase() === t.toLowerCase())) {
      setTags([...tags, t]);
    }
    setTagText("");
  };

  const cur = conflict?.current;
  return (
    <form
      className="overlay-form"
      onSubmit={(e) => {
        e.preventDefault();
        submit(overlay?.version ?? null);
      }}
    >
      <label>
        {messages.teamComment}
        <textarea value={comment} maxLength={4000} onChange={(e) => setComment(e.target.value)} />
      </label>
      <label>
        {messages.note}
        <textarea value={note} maxLength={4000} onChange={(e) => setNote(e.target.value)} />
      </label>
      <label>
        {messages.usage}
        <select value={usage} onChange={(e) => setUsage(e.target.value)}>
          <option value="">{messages.usageNone}</option>
          {USAGE.map((u) => (
            <option key={u} value={u}>
              {usageLabels[u]}
            </option>
          ))}
        </select>
      </label>
      <div>
        <ul className="tags">
          {tags.map((t) => (
            <li key={t} className="badge">
              {t}{" "}
              <button type="button" className="tab-close" aria-label={messages.tagRemove(t)} onClick={() => setTags(tags.filter((x) => x !== t))}>
                ×
              </button>
            </li>
          ))}
        </ul>
        <label>
          {messages.tagAdd}
          <input
            value={tagText}
            list={listId}
            maxLength={50}
            onChange={(e) => setTagText(e.target.value.replace(/,/g, ""))}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                addTag();
              }
            }}
          />
        </label>{" "}
        <button type="button" onClick={addTag} disabled={tagText.trim() === ""}>
          {messages.tagAddButton}
        </button>
        <datalist id={listId} aria-label={messages.tagSuggestions}>
          {suggestions.map((t) => (
            <option key={t.tag} value={t.tag} />
          ))}
        </datalist>
      </div>
      {error ? (
        <p role="alert" className="state-error">
          {error}
        </p>
      ) : null}
      {conflict ? (
        <ConflictPanel
          busy={save.isPending}
          rows={[
            { label: messages.teamComment, mine: comment, current: textOf(cur?.comment) },
            { label: messages.note, mine: note, current: textOf(cur?.note) },
            { label: messages.tags, mine: tags.join(", "), current: textOf(cur?.tags) },
            { label: messages.usage, mine: usage ? (usageLabels[usage] ?? usage) : "", current: cur?.usageStatus ? (usageLabels[String(cur.usageStatus)] ?? String(cur.usageStatus)) : "" },
          ]}
          onUseCurrent={() => {
            refreshOverlayData(client, cid);
            onDone();
          }}
          onOverwrite={() => (typeof cur?.version === "number" ? submit(cur.version) : submit(null, true))}
        />
      ) : null}
      <p className="form-actions">
        <button type="submit" disabled={save.isPending || !changed}>
          {messages.save}
        </button>
        <button type="button" onClick={onDone}>
          {messages.cancel}
        </button>
      </p>
    </form>
  );
}
