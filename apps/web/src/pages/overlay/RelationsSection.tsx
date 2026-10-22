import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import type { RelationDto, RelationWriteDto } from "@gptdba/core";
import { Loading, QueryError } from "../../components/QueryError";
import { kindLabels, messages } from "../../i18n/messages";
import { urls } from "../../lib/urls";
import { conflictOf, errorText, refreshOverlayData, useRelationMutations, useRelations, type ConflictInfo } from "../../overlayQueries";
import { useColumns, useSearch } from "../../queries";
import { ConflictPanel, textOf, type ConflictRow } from "./ConflictPanel";

const shortId = (id: string) => id.replace(/^[a-z]+:/, "");
const typeLabel = (t: string) => (t === "virtual_fk" ? messages.relationVirtualFk : messages.relationSemantic);

/** The "가상 FK·관계" part of the keys tab: list, edit/delete for edit-level users, and the add form. */
export function RelationsSection({ cid, oid, col, canEdit, openAdd }: { cid: string; oid: string; col: string | undefined; canEdit: boolean; openAdd: boolean }) {
  const relations = useRelations(cid, oid);
  const [adding, setAdding] = useState(openAdd && canEdit);
  return (
    <section aria-label={messages.relationsTitle}>
      <h2>{messages.relationsTitle}</h2>
      {relations.isPending ? <Loading /> : null}
      {relations.isError ? <QueryError error={relations.error} onRetry={() => void relations.refetch()} /> : null}
      {relations.isSuccess && relations.data.relations.length === 0 ? <p className="state muted">{messages.noRelations}</p> : null}
      {relations.isSuccess && relations.data.relations.length > 0 ? (
        <table className="grid">
          <thead>
            <tr>
              <th>{messages.relationTypeLabel}</th>
              <th>{messages.relationLabel}</th>
              <th>{messages.fkColumns}</th>
              {canEdit ? <th /> : null}
            </tr>
          </thead>
          <tbody>
            {relations.data.relations.map((r) => (
              <RelationRow key={r.id} cid={cid} oid={oid} col={col} r={r} canEdit={canEdit} />
            ))}
          </tbody>
        </table>
      ) : null}
      {canEdit && !adding ? (
        <p>
          <button type="button" onClick={() => setAdding(true)}>
            {messages.relationAdd}
          </button>
        </p>
      ) : null}
      {canEdit && adding ? <RelationForm cid={cid} oid={oid} onDone={() => setAdding(false)} /> : null}
    </section>
  );
}

function useColumnNames(cid: string, tableId: string, col: string | undefined, enabled = true) {
  const data = useColumns(cid, tableId, col, enabled).data;
  return (id: string | undefined) => (id === undefined ? undefined : (data?.columns.find((c) => c.id === id)?.name ?? id));
}

function RelationRow({ cid, oid, col, r, canEdit }: { cid: string; oid: string; col: string | undefined; r: RelationDto; canEdit: boolean }) {
  const [mode, setMode] = useState<"view" | "edit" | "confirm">("view");
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const client = useQueryClient();
  const { remove } = useRelationMutations(cid);
  const srcName = useColumnNames(cid, r.sourceTableId, col);
  const tgtName = useColumnNames(cid, r.targetTableId, col, r.targetTableId !== r.sourceTableId);
  const tName = r.targetTableId === r.sourceTableId ? srcName : tgtName;
  const mapping = r.sourceColumnId ? `${srcName(r.sourceColumnId)} → ${tName(r.targetColumnId) ?? ""}` : "";
  const outgoing = r.sourceTableId === oid;
  const otherId = outgoing ? r.targetTableId : r.sourceTableId;

  const del = (expectedVersion: number) => {
    setError(null);
    remove.mutate(
      { rid: r.id, expectedVersion },
      {
        onError: (e) => {
          const c = conflictOf(e);
          if (c && c.current === null) {
            // Someone else already deleted it: nothing left to delete.
            refreshOverlayData(client, cid);
            setMode("view");
          } else if (c) {
            setConflict(c);
          } else {
            setError(errorText(e, messages.relationDeleteFailed));
          }
        },
      },
    );
  };
  const cur = conflict?.current;
  const rows: ConflictRow[] = [
    { label: messages.relationLabel, mine: r.label, current: cur ? textOf(cur.label) : messages.conflictGone },
    { label: messages.relationNote, mine: r.note ?? "", current: textOf(cur?.note) },
  ];

  if (mode === "edit") {
    return (
      <tr>
        <td colSpan={canEdit ? 4 : 3}>
          <RelationForm cid={cid} oid={oid} initial={r} onDone={() => setMode("view")} />
        </td>
      </tr>
    );
  }
  return (
    <>
      <tr>
        <td>
          <span className={`badge badge-rel-${r.relationType}`}>{typeLabel(r.relationType)}</span>
        </td>
        <td>
          {outgoing ? "→" : "←"} <Link to={urls.object(cid, otherId, col)}>{shortId(otherId)}</Link> <span className="muted">{r.label}</span>
          {r.note ? <div className="muted">{r.note}</div> : null}
        </td>
        <td>{mapping}</td>
        {canEdit ? (
          <td>
            <button type="button" aria-label={messages.relationEdit(r.label)} onClick={() => setMode("edit")}>
              {messages.edit}
            </button>{" "}
            {mode === "confirm" ? (
              <button type="button" aria-label={`${messages.relationDeleteConfirm}: ${r.label}`} onClick={() => del(r.version)} disabled={remove.isPending}>
                {messages.relationDeleteConfirm}
              </button>
            ) : (
              <button type="button" aria-label={messages.relationDelete(r.label)} onClick={() => setMode("confirm")}>
                {messages.erdDelete}
              </button>
            )}
          </td>
        ) : null}
      </tr>
      {error || conflict ? (
        <tr>
          <td colSpan={4}>
            {error ? (
              <p role="alert" className="state-error">
                {error}
              </p>
            ) : null}
            {conflict ? (
              <ConflictPanel
                rows={rows}
                busy={remove.isPending}
                overwriteLabel={messages.conflictOverwriteDelete}
                onUseCurrent={() => {
                  refreshOverlayData(client, cid);
                  setConflict(null);
                  setMode("view");
                }}
                onOverwrite={() => (typeof cur?.version === "number" ? del(cur.version) : setConflict(null))}
              />
            ) : null}
          </td>
        </tr>
      ) : null}
    </>
  );
}

/** Create (no `initial`: source = this object, target picked by search) or edit (tables fixed). */
function RelationForm({ cid, oid, initial: latest, onDone }: { cid: string; oid: string; initial?: RelationDto; onDone: () => void }) {
  const client = useQueryClient();
  // Frozen when editing begins: a refetch must not move the version the save is based on.
  const [initial] = useState(latest);
  const { create, update } = useRelationMutations(cid);
  const [type, setType] = useState<RelationDto["relationType"]>(initial?.relationType ?? "virtual_fk");
  const [target, setTarget] = useState<{ id: string; name: string } | null>(initial ? { id: initial.targetTableId, name: shortId(initial.targetTableId) } : null);
  const sourceTableId = initial?.sourceTableId ?? oid;
  const [sourceColumn, setSourceColumn] = useState(initial?.sourceColumnId ?? "");
  const [targetColumn, setTargetColumn] = useState(initial?.targetColumnId ?? "");
  const [label, setLabel] = useState(initial?.label ?? "");
  const [note, setNote] = useState(initial?.note ?? "");
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictInfo | null>(null);
  const sourceColumns = useColumns(cid, sourceTableId, undefined, true).data?.columns ?? [];
  const targetColumns = useColumns(cid, target?.id ?? "", undefined, target !== null).data?.columns ?? [];
  const names = new Map([...sourceColumns, ...targetColumns].map((c) => [c.id, c.name]));
  const pending = create.isPending || update.isPending;

  const bodyFor = (expectedVersion?: number): RelationWriteDto => ({
    relationType: type,
    sourceTableId,
    ...(sourceColumn ? { sourceColumnId: sourceColumn } : {}),
    targetTableId: target?.id ?? "",
    ...(targetColumn ? { targetColumnId: targetColumn } : {}),
    label,
    ...(note !== "" || initial?.note ? { note } : {}),
    ...(expectedVersion !== undefined ? { expectedVersion } : {}),
  });
  const submit = (expectedVersion?: number, recreate = false) => {
    if (!target) {
      setError(messages.relationNeedTarget);
      return;
    }
    setError(null);
    const opts = {
      onSuccess: onDone,
      onError: (e: unknown) => {
        const c = conflictOf(e);
        if (c) {
          setConflict(c);
        } else {
          setError(errorText(e, messages.saveFailed));
        }
      },
    };
    if (initial && recreate) {
      // The relation was deleted meanwhile: PUT cannot bring it back, so create it again from the full draft.
      create.mutate(bodyFor(), opts);
    } else if (initial) {
      update.mutate({ rid: initial.id, body: bodyFor(expectedVersion ?? initial.version) }, opts);
    } else {
      create.mutate(bodyFor(), opts);
    }
  };
  const cur = conflict?.current;
  const nameOf = (id: unknown) => (typeof id === "string" ? (names.get(id) ?? id) : "");
  return (
    <form
      className="overlay-form"
      aria-label={initial ? messages.relationEdit(initial.label) : messages.relationAdd}
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <label>
        {messages.relationTypeLabel}
        <select value={type} onChange={(e) => setType(e.target.value as RelationDto["relationType"])}>
          <option value="virtual_fk">{messages.relationVirtualFk}</option>
          <option value="semantic">{messages.relationSemantic}</option>
        </select>
      </label>
      <div>
        {messages.relationSourceTable}: <strong>{shortId(sourceTableId)}</strong>
      </div>
      {initial ? (
        <div>
          {messages.relationTargetTable}: <strong>{shortId(initial.targetTableId)}</strong>
        </div>
      ) : (
        <TargetPicker cid={cid} target={target} onPick={(t) => { setTarget(t); setTargetColumn(""); }} onClear={() => setTarget(null)} />
      )}
      <label>
        {messages.relationSourceColumn}
        <select value={sourceColumn} onChange={(e) => setSourceColumn(e.target.value)}>
          <option value="">{messages.relationNoColumn}</option>
          {sourceColumns.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {messages.relationTargetColumn}
        <select value={targetColumn} onChange={(e) => setTargetColumn(e.target.value)} disabled={target === null}>
          <option value="">{messages.relationNoColumn}</option>
          {targetColumns.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
      </label>
      <label>
        {messages.relationLabel}
        <input value={label} maxLength={200} onChange={(e) => setLabel(e.target.value)} />
      </label>
      <label>
        {messages.relationNote}
        <textarea value={note} maxLength={4000} onChange={(e) => setNote(e.target.value)} />
      </label>
      {error ? (
        <p role="alert" className="state-error">
          {error}
        </p>
      ) : null}
      {conflict ? (
        <ConflictPanel
          busy={pending}
          rows={[
            { label: messages.relationTypeLabel, mine: typeLabel(type), current: cur ? typeLabel(String(cur.relationType)) : messages.conflictGone },
            { label: messages.relationSourceColumn, mine: nameOf(sourceColumn || undefined), current: nameOf(cur?.sourceColumnId) },
            { label: messages.relationTargetColumn, mine: nameOf(targetColumn || undefined), current: nameOf(cur?.targetColumnId) },
            { label: messages.relationLabel, mine: label, current: textOf(cur?.label) },
            { label: messages.relationNote, mine: note, current: textOf(cur?.note) },
          ]}
          onUseCurrent={() => {
            refreshOverlayData(client, cid);
            onDone();
          }}
          onOverwrite={() => (typeof cur?.version === "number" ? submit(cur.version) : submit(undefined, true))}
        />
      ) : null}
      <p className="form-actions">
        <button type="submit" disabled={pending}>
          {messages.save}
        </button>
        <button type="button" onClick={onDone}>
          {messages.cancel}
        </button>
      </p>
    </form>
  );
}

/** Finds the target table/view with the regular search API. */
function TargetPicker({ cid, target, onPick, onClear }: { cid: string; target: { id: string; name: string } | null; onPick: (t: { id: string; name: string }) => void; onClear: () => void }) {
  const [text, setText] = useState("");
  const q = text.trim();
  const search = useSearch(cid, q, "table,view", target === null && q.length >= 2);
  if (target) {
    return (
      <div>
        {messages.relationTargetTable}: <strong>{target.name}</strong>{" "}
        <button type="button" onClick={onClear}>
          {messages.relationTargetChange}
        </button>
      </div>
    );
  }
  const hits = q.length >= 2 ? (search.data?.pages.flatMap((p) => p.hits) ?? []).filter((h) => h.object.kind === "table" || h.object.kind === "view") : [];
  return (
    <div className="erd-add">
      <input type="search" role="searchbox" aria-label={messages.relationTargetSearch} placeholder={messages.relationTargetSearch} maxLength={200} value={text} onChange={(e) => setText(e.target.value)} />
      {hits.length > 0 ? (
        <ul className="erd-add-results plain">
          {hits.slice(0, 10).map((h) => (
            <li key={h.object.id}>
              <button type="button" aria-label={messages.relationTargetPick(h.object.name)} onClick={() => onPick({ id: h.object.id, name: shortId(h.object.id) })}>
                {h.object.name}
              </button>{" "}
              <span className="badge">{kindLabels[h.object.kind] ?? h.object.kind}</span> <span className="muted">{h.object.schemaName}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
