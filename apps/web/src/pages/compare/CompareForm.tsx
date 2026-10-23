import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import type { EnvComparisonDto, EnvComparisonWriteDto, SchemaMappingDto } from "@gptdba/core";
import { ApiRequestError } from "../../api/http";
import { Loading, QueryError } from "../../components/QueryError";
import { useEnv } from "../../context";
import { compareMessages as t } from "../../i18n/messages";
import { conflictOf } from "../../overlayQueries";
import { useComparisons, useConnections, useMe, useSchemaNames } from "../../queries";
import { urls } from "../../lib/urls";

interface Draft {
  name: string;
  base: string;
  target: string;
  rows: SchemaMappingDto[];
  includeComments: boolean;
  includeColumnOrder: boolean;
  version: number | undefined;
}

const EMPTY: Draft = { name: "", base: "", target: "", rows: [], includeComments: false, includeColumnOrder: false, version: undefined };
const fromDto = (c: EnvComparisonDto): Draft => ({ name: c.name, base: c.baseConnectionId, target: c.targetConnectionId, rows: c.schemaMap.map((r) => ({ ...r })), includeComments: c.options.includeComments, includeColumnOrder: c.options.includeColumnOrder === true, version: c.version });

/** Local validation; the server stays authoritative. */
function problem(d: Draft): string | undefined {
  if (d.name.trim() === "") return t.nameRequired;
  if (d.base === "" || d.target === "") return t.connectionsRequired;
  if (d.rows.some((r) => r.base === "" || r.target === "")) return t.rowIncomplete;
  const dup = (xs: string[]) => new Set(xs).size !== xs.length;
  if (dup(d.rows.map((r) => r.base)) || dup(d.rows.map((r) => r.target))) return t.rowDuplicate;
  return undefined;
}

export function CompareForm() {
  const { id } = useParams();
  const list = useComparisons();
  if (id === undefined) return <FormBody initial={EMPTY} />;
  if (list.isPending) return <Loading />;
  if (list.isError) return <QueryError error={list.error} onRetry={() => void list.refetch()} notFound={t.notFound} />;
  const found = list.data.comparisons.find((c) => c.id === id);
  if (!found) return <p role="alert" className="state state-error">{t.notFound}</p>;
  return <FormBody initial={fromDto(found)} existing={found} />;
}

function FormBody({ initial, existing }: { initial: Draft; existing?: EnvComparisonDto }) {
  const { api } = useEnv();
  const navigate = useNavigate();
  const client = useQueryClient();
  const me = useMe().data;
  const connections = useConnections().data?.connections ?? [];
  const [draft, setDraft] = useState<Draft>(initial);
  const [message, setMessage] = useState<string | undefined>();
  const [conflict, setConflict] = useState<EnvComparisonDto | null | undefined>();
  const [confirming, setConfirming] = useState(false);
  const baseSchemas = useSchemaNames(draft.base).data ?? [];
  const targetSchemas = useSchemaNames(draft.target).data ?? [];
  const baseConn = connections.find((c) => c.id === draft.base);
  const targetOptions = connections.filter((c) => c.id !== draft.base && baseConn !== undefined && c.adapterId === baseConn.adapterId);
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const setRow = (i: number, patch: Partial<SchemaMappingDto>) => set({ rows: draft.rows.map((r, j) => (j === i ? { ...r, ...patch } : r)) });
  const canDelete = existing !== undefined && me !== undefined && (me.user.isSystemAdmin || existing.createdBy?.id === me.user.id);

  const save = useMutation({
    mutationFn: () => {
      const body: EnvComparisonWriteDto = {
        name: draft.name.trim(),
        baseConnectionId: draft.base,
        targetConnectionId: draft.target,
        schemaMap: draft.rows,
        options: { includeComments: draft.includeComments, includeColumnOrder: draft.includeColumnOrder },
      };
      return existing ? api.updateComparison(existing.id, { ...body, expectedVersion: draft.version }) : api.createComparison(body);
    },
    onSuccess: (saved) => {
      void client.invalidateQueries({ queryKey: ["comparisons"] });
      navigate(urls.comparison(saved.id));
    },
    onError: (error) => {
      const c = conflictOf(error);
      if (c) {
        setConflict((c.current as unknown as EnvComparisonDto | null) ?? null);
        setMessage(undefined);
      } else {
        setConflict(undefined);
        setMessage(error instanceof ApiRequestError && error.code === "ADAPTER_MISMATCH" ? t.adapterMismatch : t.saveFailed(error instanceof Error ? error.message : String(error)));
      }
    },
  });
  const remove = useMutation({
    mutationFn: () => api.deleteComparison((existing as EnvComparisonDto).id),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["comparisons"] });
      navigate(urls.compare());
    },
    onError: () => setConfirming(false),
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const p = problem(draft);
    setConflict(undefined);
    setMessage(p);
    if (!p) save.mutate();
  };
  const useCurrent = () => {
    if (conflict) setDraft(fromDto(conflict));
    else void client.invalidateQueries({ queryKey: ["comparisons"] });
    setConflict(undefined);
    setMessage(undefined);
    save.reset();
  };

  return (
    <section>
      <p className="crumbs">
        <Link to={existing ? urls.comparison(existing.id) : urls.compare()}>←</Link>
      </p>
      <h1>{existing ? t.editTitle : t.newTitle}</h1>
      <form onSubmit={submit} noValidate>
        <p>
          <label>
            {t.name} <input value={draft.name} maxLength={200} onChange={(e) => set({ name: e.target.value })} />
          </label>
        </p>
        <p>
          <label>
            {t.baseConnection}{" "}
            <select value={draft.base} onChange={(e) => set({ base: e.target.value, target: draft.target === e.target.value ? "" : draft.target, rows: draft.rows.map((r) => ({ ...r, base: "" })) })}>
              <option value="">{t.choose}</option>
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        </p>
        <p>
          <label>
            {t.targetConnection}{" "}
            <select value={draft.target} onChange={(e) => set({ target: e.target.value, rows: draft.rows.map((r) => ({ ...r, target: "" })) })}>
              <option value="">{t.choose}</option>
              {targetOptions.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>{" "}
          <span className="muted">{t.targetHint}</span>
        </p>
        <fieldset>
          <legend>{t.mapping}</legend>
          <p className="muted">{t.mappingHint}</p>
          {draft.rows.map((r, i) => (
            <p key={i} className="form-actions">
              <select aria-label={t.baseSchema(i + 1)} value={r.base} onChange={(e) => setRow(i, { base: e.target.value })}>
                <option value="">{t.choose}</option>
                {schemaOptions(baseSchemas, r.base)}
              </select>{" "}
              →{" "}
              <select aria-label={t.targetSchema(i + 1)} value={r.target} onChange={(e) => setRow(i, { target: e.target.value })}>
                <option value="">{t.choose}</option>
                {schemaOptions(targetSchemas, r.target)}
              </select>{" "}
              <button type="button" aria-label={t.removeMapping(i + 1)} onClick={() => set({ rows: draft.rows.filter((_, j) => j !== i) })}>
                ×
              </button>
            </p>
          ))}
          <button type="button" onClick={() => set({ rows: [...draft.rows, { base: "", target: "" }] })}>
            {t.addMapping}
          </button>
        </fieldset>
        <p>
          <label>
            <input type="checkbox" checked={draft.includeComments} onChange={(e) => set({ includeComments: e.target.checked })} /> {t.includeComments}
          </label>{" "}
          <span className="muted">{t.includeCommentsHint}</span>
        </p>
        <p>
          <label>
            <input type="checkbox" checked={draft.includeColumnOrder} onChange={(e) => set({ includeColumnOrder: e.target.checked })} /> {t.includeColumnOrder}
          </label>{" "}
          <span className="muted">{t.includeColumnOrderHint}</span>
        </p>
        {message ? (
          <p role="alert" className="state-error">
            {message}
          </p>
        ) : null}
        {conflict !== undefined ? (
          <div role="alert" className="conflict">
            <p>{t.conflict}</p>
            <button type="button" onClick={useCurrent}>
              {t.loadCurrent}
            </button>
          </div>
        ) : null}
        <p className="form-actions">
          <button type="submit" disabled={save.isPending}>
            {save.isPending ? t.saving : t.save}
          </button>
          <Link to={existing ? urls.comparison(existing.id) : urls.compare()}>{t.cancel}</Link>
          {canDelete ? (
            <button type="button" onClick={() => setConfirming(true)}>
              {t.remove}
            </button>
          ) : null}
        </p>
      </form>
      {remove.isError ? (
        <p role="alert" className="state-error">
          {t.removeFailed}
        </p>
      ) : null}
      {confirming && existing ? <ConfirmDelete name={existing.name} busy={remove.isPending} onCancel={() => setConfirming(false)} onConfirm={() => remove.mutate()} /> : null}
    </section>
  );
}

/** The saved value stays selectable even when the schema is gone from the latest collection. */
function schemaOptions(names: string[], current: string) {
  const all = current !== "" && !names.includes(current) ? [...names, current] : names;
  return all.map((n) => (
    <option key={n} value={n}>
      {n}
    </option>
  ));
}

function ConfirmDelete({ name, busy, onCancel, onConfirm }: { name: string; busy: boolean; onCancel: () => void; onConfirm: () => void }) {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);
  return (
    <div className="dialog card" role="dialog" aria-modal="true" aria-labelledby="cmp-del-title">
      <h2 id="cmp-del-title">{t.removeTitle}</h2>
      <p>{t.removeBody(name)}</p>
      <p className="form-actions">
        <button ref={first} type="button" onClick={onCancel}>
          {t.cancel}
        </button>
        <button type="button" onClick={onConfirm} disabled={busy}>
          {t.remove}
        </button>
      </p>
    </div>
  );
}
