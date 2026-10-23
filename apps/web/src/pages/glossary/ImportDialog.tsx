import { useEffect, useId, useRef, useState } from "react";
import type { GlossaryImportResultDto } from "@gptdba/core";
import type { GlossaryKind } from "../../api/endpoints";
import { ApiRequestError } from "../../api/http";
import { glossaryMessages as t } from "../../i18n/messages";
import { useImportGlossary } from "../../glossaryQueries";
import { KIND_LABEL } from "./GlossaryForm";

type Mode = "merge" | "replace";
const KINDS: GlossaryKind[] = ["words", "domains", "terms"];
const COUNT_ROWS = [
  ["added", t.rowAdded],
  ["updated", t.rowUpdated],
  ["removed", t.rowRemoved],
] as const;

/** File → preview (dryRun) → apply. Apply is possible only for a preview of the current file/mode/kind without errors. */
export function ImportDialog({ onClose, onApplied }: { onClose: () => void; onApplied: () => void }) {
  const id = useId();
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  const [file, setFile] = useState<File | null>(null);
  const [mode, setMode] = useState<Mode>("merge");
  const [kind, setKind] = useState<GlossaryKind>("words");
  const [preview, setPreview] = useState<GlossaryImportResultDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const run = useImportGlossary();
  const isCsv = file !== null && file.name.toLowerCase().endsWith(".csv");
  const invalidate = () => {
    setPreview(null);
    setError(null);
  };

  const go = (dryRun: boolean) => {
    if (!file) return;
    setError(null);
    run.mutate(
      { file, mode, dryRun, ...(isCsv ? { kind } : {}) },
      {
        onSuccess: (r) => {
          if (dryRun) setPreview(r);
          else onApplied();
        },
        onError: (e) => setError(`${t.importFailed}${e instanceof ApiRequestError ? ` (${e.message})` : ""}`),
      },
    );
  };
  const canApply = file !== null && preview !== null && preview.errors.length === 0 && !run.isPending;
  return (
    <div className="dialog-backdrop" onKeyDown={(e) => e.key === "Escape" && !run.isPending && onClose()}>
      <div className="dialog card" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`}>
        <h2 id={`${id}-title`}>{t.importTitle}</h2>
        <p>
          <label>
            {t.file}{" "}
            <input
              ref={first}
              type="file"
              accept=".csv,.xlsx"
              onChange={(e) => {
                setFile(e.target.files?.[0] ?? null);
                invalidate();
              }}
            />
          </label>
          <span className="muted"> {t.fileHint}</span>
        </p>
        {isCsv ? (
          <p>
            <label>
              {t.kind}{" "}
              <select
                value={kind}
                onChange={(e) => {
                  setKind(e.target.value as GlossaryKind);
                  invalidate();
                }}
              >
                {KINDS.map((k) => (
                  <option key={k} value={k}>
                    {KIND_LABEL[k]}
                  </option>
                ))}
              </select>
            </label>
          </p>
        ) : null}
        <fieldset>
          <legend>{t.mode}</legend>
          {(["merge", "replace"] as const).map((m) => (
            <label key={m}>
              <input
                type="radio"
                name={`${id}-mode`}
                checked={mode === m}
                onChange={() => {
                  setMode(m);
                  invalidate();
                }}
              />{" "}
              {m === "merge" ? t.modeMerge : t.modeReplace}{" "}
            </label>
          ))}
        </fieldset>
        {mode === "replace" ? <p className="state state-error">{t.replaceWarning}</p> : null}
        {preview ? (
          <>
            <table className="grid" aria-label={t.summaryLabel}>
              <thead>
                <tr>
                  <th />
                  <th>{t.tabWords}</th>
                  <th>{t.tabDomains}</th>
                  <th>{t.tabTerms}</th>
                </tr>
              </thead>
              <tbody>
                {COUNT_ROWS.map(([key, label]) => (
                  <tr key={key}>
                    <th scope="row">{label}</th>
                    <td>{preview[key].words}</td>
                    <td>{preview[key].domains}</td>
                    <td>{preview[key].terms}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {preview.errors.length > 0 ? (
              <>
                <p className="state-error">{t.errorsTitle(preview.errors.length)}</p>
                <table className="grid">
                  <thead>
                    <tr>
                      <th>{t.errSheet}</th>
                      <th>{t.errRow}</th>
                      <th>{t.errMessage}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.errors.map((e, i) => (
                      <tr key={i}>
                        <td>{e.sheet}</td>
                        <td>{e.row}</td>
                        <td>{e.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </>
            ) : null}
          </>
        ) : null}
        {error ? (
          <p role="alert" className="state-error">
            {error}
          </p>
        ) : null}
        <p className="form-actions">
          <button type="button" onClick={() => go(true)} disabled={!file || run.isPending}>
            {run.isPending && run.variables?.dryRun ? t.previewing : t.preview}
          </button>
          <button type="button" onClick={() => go(false)} disabled={!canApply}>
            {run.isPending && run.variables?.dryRun === false ? t.applying : t.apply}
          </button>
          <button type="button" onClick={onClose}>
            {t.close}
          </button>
        </p>
      </div>
    </div>
  );
}
