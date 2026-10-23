import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { DefinitionExportFormat } from "@gptdba/core";
import { useEnv } from "../context";
import { exportMessages as t } from "../i18n/messages";
import { exportErrorText } from "./ExportDialog";

/** "정의서" menu of the object page: this object as Excel or Markdown. */
export function ObjectExportMenu({ cid, oid, col }: { cid: string; oid: string; col: string | undefined }) {
  const { exportDefinitions, saveBlob } = useEnv();
  const [open, setOpen] = useState(false);
  const run = useMutation({
    mutationFn: (format: DefinitionExportFormat) => exportDefinitions(cid, { format, objects: oid, ...(col ? { collection: col } : {}) }),
    onSuccess: ({ blob, filename }) => saveBlob(blob, filename),
  });
  const pick = (format: DefinitionExportFormat) => {
    setOpen(false);
    run.mutate(format);
  };
  return (
    <div className="export-menu" onKeyDown={(e) => e.key === "Escape" && setOpen(false)}>
      <button type="button" aria-haspopup="menu" aria-expanded={open} aria-label={t.objectMenu} title={t.objectMenuLabel} disabled={run.isPending} onClick={() => setOpen(!open)}>
        {run.isPending ? t.pending : t.objectMenu}
      </button>
      {open ? (
        <div role="menu" aria-label={t.objectMenuLabel}>
          <button type="button" role="menuitem" onClick={() => pick("xlsx")}>
            {t.excel}
          </button>{" "}
          <button type="button" role="menuitem" onClick={() => pick("md")}>
            {t.markdown}
          </button>
        </div>
      ) : null}
      {run.isError ? (
        <span role="alert" className="state-error">
          {exportErrorText(run.error)}
        </span>
      ) : null}
    </div>
  );
}
