import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { ColumnDto, ColumnOverlayWriteDto } from "@gptdba/core";
import { messages } from "../../i18n/messages";
import { conflictOf, errorText, refreshOverlayData, useSaveColumnOverlay, type ConflictInfo } from "../../overlayQueries";
import { ConflictPanel, textOf } from "./ConflictPanel";

export function Marks({ c }: { c: ColumnDto }) {
  return (
    <>
      {c.overlay?.personalInfo ? <span className="badge badge-pii">{messages.personalInfo}</span> : null}{" "}
      {c.overlay?.encrypted ? <span className="badge badge-enc">{messages.encrypted}</span> : null}
    </>
  );
}

/** One column row; edit-level users get a per-row editor (team description, memo, personal-info and encrypted marks). */
export function ColumnRow({ cid, oid, c, canEdit }: { cid: string; oid: string; c: ColumnDto; canEdit: boolean }) {
  const [editing, setEditing] = useState(false);
  return editing ? (
    <ColumnEditRow cid={cid} oid={oid} c={c} onDone={() => setEditing(false)} />
  ) : (
    <tr>
      <td>{c.ordinal}</td>
      <td>{c.name}</td>
      <td>{c.dataType}</td>
      <td>{c.nullable ? messages.yes : messages.no}</td>
      <td>{c.defaultValue ?? ""}</td>
      <td>{c.effectiveComment ?? ""}</td>
      <td>{c.overlay?.note ?? ""}</td>
      <td>
        <Marks c={c} />
      </td>
      {canEdit ? (
        <td>
          <button type="button" aria-label={messages.colEditRow(c.name)} onClick={() => setEditing(true)}>
            {messages.edit}
          </button>
        </td>
      ) : null}
    </tr>
  );
}

function ColumnEditRow({ cid, oid, c, onDone }: { cid: string; oid: string; c: ColumnDto; onDone: () => void }) {
  const client = useQueryClient();
  // Frozen when editing begins (see ObjectOverlayEditor).
  const [o] = useState(c.overlay);
  const [comment, setComment] = useState(o?.comment ?? "");
  const [note, setNote] = useState(o?.note ?? "");
  const [personalInfo, setPersonalInfo] = useState(o?.personalInfo ?? false);
  const [encrypted, setEncrypted] = useState(o?.encrypted ?? false);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const save = useSaveColumnOverlay(cid);

  const bodyFor = (expectedVersion: number | null, recreate = false): ColumnOverlayWriteDto => {
    const body: ColumnOverlayWriteDto = { objectId: oid, expectedVersion };
    if (recreate || comment !== (o?.comment ?? "")) body.comment = comment;
    if (recreate || note !== (o?.note ?? "")) body.note = note;
    if (recreate || personalInfo !== (o?.personalInfo ?? false)) body.personalInfo = personalInfo;
    if (recreate || encrypted !== (o?.encrypted ?? false)) body.encrypted = encrypted;
    return body;
  };
  const changed = Object.keys(bodyFor(null)).length > 2;
  const submit = (expectedVersion: number | null, recreate = false) => {
    setError(null);
    save.mutate(
      { colId: c.id, body: bodyFor(expectedVersion, recreate) },
      {
        onSuccess: onDone,
        onError: (e) => {
          const k = conflictOf(e);
          if (k) {
            setConflict(k);
          } else {
            setError(errorText(e, messages.saveFailed));
          }
        },
      },
    );
  };
  const cur = conflict?.current;
  return (
    <>
      <tr>
        <td>{c.ordinal}</td>
        <td>{c.name}</td>
        <td>{c.dataType}</td>
        <td>{c.nullable ? messages.yes : messages.no}</td>
        <td>{c.defaultValue ?? ""}</td>
        <td>
          <input aria-label={messages.colEditComment(c.name)} value={comment} maxLength={4000} onChange={(e) => setComment(e.target.value)} />
        </td>
        <td>
          <input aria-label={messages.colEditNote(c.name)} value={note} maxLength={4000} onChange={(e) => setNote(e.target.value)} />
        </td>
        <td>
          <label>
            <input type="checkbox" aria-label={messages.colEditPersonal(c.name)} checked={personalInfo} onChange={(e) => setPersonalInfo(e.target.checked)} /> {messages.personalInfo}
          </label>{" "}
          <label>
            <input type="checkbox" aria-label={messages.colEditEncrypted(c.name)} checked={encrypted} onChange={(e) => setEncrypted(e.target.checked)} /> {messages.encrypted}
          </label>
        </td>
        <td>
          <button type="button" onClick={() => submit(o?.version ?? null)} disabled={save.isPending || !changed}>
            {messages.save}
          </button>{" "}
          <button type="button" onClick={onDone}>
            {messages.cancel}
          </button>
        </td>
      </tr>
      {error || conflict ? (
        <tr>
          <td colSpan={9}>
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
                  { label: messages.colNote, mine: note, current: textOf(cur?.note) },
                  { label: messages.personalInfo, mine: textOf(personalInfo), current: textOf(cur?.personalInfo ?? false) },
                  { label: messages.encrypted, mine: textOf(encrypted), current: textOf(cur?.encrypted ?? false) },
                ]}
                onUseCurrent={() => {
                  refreshOverlayData(client, cid);
                  onDone();
                }}
                onOverwrite={() => (typeof cur?.version === "number" ? submit(cur.version) : submit(null, true))}
              />
            ) : null}
          </td>
        </tr>
      ) : null}
    </>
  );
}
