import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { ColumnOverlayWriteDto } from "@gptdba/core";
import type { SensitiveAwareColumn } from "../../api/sensitiveTypes";
import { CandidateMark, ConfirmedBadge, failureText } from "../sensitive/sensitiveParts";
import { useSensitiveDecisions } from "../../sensitiveQueries";
import { messages, namingMessages } from "../../i18n/messages";
import { conflictOf, errorText, refreshOverlayData, useSaveColumnOverlay, type ConflictInfo } from "../../overlayQueries";
import { ConflictPanel, textOf } from "./ConflictPanel";

/** The sensitive decision wins over the legacy 개인정보 flag when the server reports one (GPTWEB-29). */
const isPersonal = (c: SensitiveAwareColumn): boolean => (c.sensitive ? c.sensitive.status === "confirmed" : (c.overlay?.personalInfo ?? false));

export function Marks({ c, cid, oid, canEdit }: { c: SensitiveAwareColumn; cid: string; oid: string; canEdit: boolean }) {
  return (
    <>
      {c.sensitive?.status === "confirmed" ? (
        <ConfirmedBadge category={c.sensitive.category} />
      ) : c.sensitive === undefined && c.overlay?.personalInfo ? (
        <span className="badge badge-pii">{messages.personalInfo}</span>
      ) : null}{" "}
      {c.candidate && c.sensitive === undefined ? <CandidateMark cid={cid} oid={oid} columnId={c.id} name={c.name} category={c.candidate.category} version={c.overlay?.version ?? null} canEdit={canEdit} /> : null}{" "}
      {c.overlay?.encrypted ? <span className="badge badge-enc">{messages.encrypted}</span> : null}
    </>
  );
}

/** One column row; edit-level users get a per-row editor (team description, memo, personal-info and encrypted marks). */
export function NamingMark({ messages: texts }: { messages: readonly string[] }) {
  const title = texts.join("\n");
  return (
    <span className="naming-mark" role="img" aria-label={`${namingMessages.markLabel(texts.length)}: ${texts.join(" / ")}`} title={title}>
      ⚠
    </span>
  );
}

export function ColumnRow({ cid, oid, c, canEdit, violations = [] }: { cid: string; oid: string; c: SensitiveAwareColumn; canEdit: boolean; violations?: readonly string[] }) {
  const [editing, setEditing] = useState(false);
  return editing ? (
    <ColumnEditRow cid={cid} oid={oid} c={c} onDone={() => setEditing(false)} />
  ) : (
    <tr>
      <td>{c.ordinal}</td>
      <td>
        {c.name}
        {violations.length > 0 ? <> <NamingMark messages={violations} /></> : null}
      </td>
      <td>{c.dataType}</td>
      <td>{c.nullable ? messages.yes : messages.no}</td>
      <td>{c.defaultValue ?? ""}</td>
      <td>{c.effectiveComment ?? ""}</td>
      <td>{c.overlay?.note ?? ""}</td>
      <td>
        <Marks c={c} cid={cid} oid={oid} canEdit={canEdit} />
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

function ColumnEditRow({ cid, oid, c, onDone }: { cid: string; oid: string; c: SensitiveAwareColumn; onDone: () => void }) {
  const client = useQueryClient();
  // Frozen when editing begins (see ObjectOverlayEditor).
  const [o] = useState(c.overlay);
  const [comment, setComment] = useState(o?.comment ?? "");
  const [note, setNote] = useState(o?.note ?? "");
  const basePersonal = isPersonal(c);
  const [personalInfo, setPersonalInfo] = useState(basePersonal);
  const [encrypted, setEncrypted] = useState(o?.encrypted ?? false);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const save = useSaveColumnOverlay(cid);
  const decisions = useSensitiveDecisions(cid);

  // The 개인정보 flag is a decision, never an overlay field: it goes through the decisions endpoint (GPTWEB-29).
  const personalChanged = personalInfo !== basePersonal;
  const bodyFor = (expectedVersion: number | null, recreate = false): ColumnOverlayWriteDto => {
    const body: ColumnOverlayWriteDto = { objectId: oid, expectedVersion };
    if (recreate || comment !== (o?.comment ?? "")) body.comment = comment;
    if (recreate || note !== (o?.note ?? "")) body.note = note;
    if (recreate || encrypted !== (o?.encrypted ?? false)) body.encrypted = encrypted;
    return body;
  };
  const overlayChanged = Object.keys(bodyFor(null)).length > 2;
  const changed = overlayChanged || personalChanged;
  const fail = (e: unknown) => {
    const k = conflictOf(e);
    if (k) {
      setConflict(k);
    } else {
      setError(errorText(e, messages.saveFailed));
    }
  };
  const decide = (version: number | null) => {
    const category = c.candidate?.category ?? c.sensitive?.category ?? "other";
    decisions.mutate(
      { items: [{ objectId: oid, columnId: c.id, ...(personalInfo ? { decision: "confirm" as const, category } : { decision: "clear" as const }), expectedVersion: version }] },
      {
        onSuccess: (r) => {
          const text = failureText(r, [{ columnId: c.id, name: c.name }]);
          if (text) setError(text);
          else onDone();
        },
        onError: (e) => setError(errorText(e, messages.saveFailed)),
      },
    );
  };
  const submit = (expectedVersion: number | null, recreate = false) => {
    setError(null);
    if (!overlayChanged && !recreate) {
      decide(expectedVersion);
      return;
    }
    save.mutate(
      { colId: c.id, body: bodyFor(expectedVersion, recreate) },
      {
        onSuccess: (res) => (personalChanged ? decide(res.overlay.version) : onDone()),
        onError: fail,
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
          <button type="button" onClick={() => submit(o?.version ?? null)} disabled={save.isPending || decisions.isPending || !changed}>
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
                busy={save.isPending || decisions.isPending}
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
