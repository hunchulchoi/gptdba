import { useEffect, useId, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { DefinitionExportFormat, DefinitionExportQuery } from "@gptdba/core";
import { ApiRequestError } from "../api/http";
import { useEnv } from "../context";
import { exportMessages as t } from "../i18n/messages";

export function exportErrorText(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 413 || error.code === "EXPORT_TOO_LARGE") return t.tooLarge;
    if (error.status === 503 || error.status === 429) return t.busy;
    return t.failed(error.message);
  }
  return t.failed(error instanceof Error ? error.message : String(error));
}

type Scope = "connection" | "schema" | "objects";

interface Props {
  cid: string;
  col: string | undefined;
  /** Set on a schema page: enables the "현재 스키마" scope. */
  schemaId?: string;
  /** Ticked objects on the page: enables the "선택한 객체" scope. */
  objectIds?: string[];
}

/** Button + modal on pages with an export scope. */
export function ExportButton(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        {t.open}
      </button>
      {open ? <ExportDialog {...props} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function ExportDialog({ cid, col, schemaId, objectIds = [], onClose }: Props & { onClose: () => void }) {
  const { exportDefinitions, saveBlob } = useEnv();
  const id = useId();
  const hasObjects = objectIds.length > 0;
  const [scope, setScope] = useState<Scope>(hasObjects ? "objects" : schemaId ? "schema" : "connection");
  const [format, setFormat] = useState<DefinitionExportFormat>("xlsx");
  const [relationalOnly, setRelationalOnly] = useState(true);
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  const run = useMutation({
    mutationFn: (q: DefinitionExportQuery) => exportDefinitions(cid, q),
    onSuccess: ({ blob, filename }) => {
      saveBlob(blob, filename);
      onClose();
    },
  });
  const submit = () => {
    const q: DefinitionExportQuery = { format };
    if (scope === "objects") q.objects = objectIds.join(",");
    else if (scope === "schema" && schemaId) q.schema = schemaId;
    if (relationalOnly) q.kind = "table,view";
    if (col) q.collection = col;
    run.mutate(q);
  };
  const showScope = schemaId !== undefined || hasObjects;
  const radio = (group: string, label: string, checked: boolean, onChange: () => void, ref?: React.Ref<HTMLInputElement>) => (
    <label>
      <input ref={ref} type="radio" name={`${id}-${group}`} checked={checked} onChange={onChange} /> {label}
    </label>
  );
  return (
    <div className="dialog-backdrop" onKeyDown={(e) => e.key === "Escape" && !run.isPending && onClose()}>
      <div className="dialog card" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`}>
        <h2 id={`${id}-title`}>{t.title}</h2>
        {showScope ? (
          <fieldset>
            <legend>{t.scope}</legend>
            {radio("scope", t.scopeConnection, scope === "connection", () => setScope("connection"), first)}{" "}
            {schemaId !== undefined ? radio("scope", t.scopeSchema, scope === "schema", () => setScope("schema")) : null}{" "}
            {hasObjects ? radio("scope", t.scopeObjects(objectIds.length), scope === "objects", () => setScope("objects")) : null}
          </fieldset>
        ) : null}
        <fieldset>
          <legend>{t.format}</legend>
          {radio("format", t.formatXlsx, format === "xlsx", () => setFormat("xlsx"), showScope ? undefined : first)}{" "}
          {radio("format", t.formatMd, format === "md", () => setFormat("md"))}
        </fieldset>
        <fieldset>
          <legend>{t.kind}</legend>
          {radio("kind", t.kindRelational, relationalOnly, () => setRelationalOnly(true))}{" "}
          {radio("kind", t.kindAll, !relationalOnly, () => setRelationalOnly(false))}
        </fieldset>
        {run.isError ? (
          <p role="alert" className="state-error">
            {exportErrorText(run.error)}
          </p>
        ) : null}
        <p className="form-actions">
          <button type="button" onClick={submit} disabled={run.isPending}>
            {run.isPending ? t.pending : t.submit}
          </button>
          <button type="button" onClick={onClose}>
            {t.cancel}
          </button>
        </p>
      </div>
    </div>
  );
}
