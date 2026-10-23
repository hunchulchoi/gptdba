import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { useSearchParams } from "react-router";
import type { GlossaryDomainDto, GlossaryResponse, GlossaryTermDto, GlossaryWordDto } from "@gptdba/core";
import type { GlossaryKind } from "../../api/endpoints";
import { ApiRequestError } from "../../api/http";
import type { GlossaryDownload } from "../../api/export";
import { Loading, QueryError } from "../../components/QueryError";
import { useEnv } from "../../context";
import { useDeleteGlossaryItem, useGlossary } from "../../glossaryQueries";
import { glossaryMessages as t } from "../../i18n/messages";
import { useMe, useRegisterTab } from "../../queries";
import { GlossaryForm, KIND_LABEL, type GlossaryItem } from "./GlossaryForm";
import { ImportDialog } from "./ImportDialog";

const KINDS: GlossaryKind[] = ["words", "domains", "terms"];
type Cell = string | number | undefined;

/** Columns and the searchable text of each kind. */
function columnsOf(kind: GlossaryKind, g: GlossaryResponse): { heads: string[]; rows: { item: GlossaryItem; cells: Cell[] }[] } {
  const wordName = (id: string) => g.words.find((w) => w.id === id)?.name ?? id;
  if (kind === "words") {
    return {
      heads: [t.colName, t.colAbbr, t.colEnglish, t.colSynonyms, t.colClassWord],
      rows: g.words.map((w: GlossaryWordDto) => ({ item: w, cells: [w.name, w.abbreviation, w.englishName, w.synonyms.join(", "), w.isClassWord ? t.yes : ""] })),
    };
  }
  if (kind === "domains") {
    return {
      heads: [t.colDomainName, t.colGroup, t.colType, t.colDescription],
      rows: g.domains.map((d: GlossaryDomainDto) => ({ item: d, cells: [d.name, d.group, t.typeOf(d.dataType, d.length, d.scale), d.description] })),
    };
  }
  return {
    heads: [t.colName, t.colColumnName, t.colWords, t.colDomain],
    rows: g.terms.map((x: GlossaryTermDto) => ({ item: x, cells: [x.name, x.columnName, x.wordIds.map(wordName).join(" "), g.domains.find((d) => d.id === x.domainId)?.name] })),
  };
}

export function GlossaryPage() {
  const me = useMe().data;
  const isAdmin = me?.user.isSystemAdmin === true;
  const list = useGlossary();
  const [params, setParams] = useSearchParams();
  const tab: GlossaryKind = KINDS.find((k) => k === params.get("tab")) ?? "words";
  const [filter, setFilter] = useState("");
  const [editing, setEditing] = useState<{ item?: GlossaryItem } | null>(null);
  const [importing, setImporting] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const del = useDeleteGlossaryItem(tab);
  const { exportGlossary, saveBlob } = useEnv();
  const download = useMutation({
    mutationFn: (what: GlossaryDownload) => exportGlossary(what),
    onSuccess: ({ blob, filename }) => saveBlob(blob, filename),
    onError: () => setNotice({ kind: "error", text: t.downloadFailed }),
  });
  useRegisterTab(t.title);

  const g = list.data;
  const count = (k: GlossaryKind) => (g ? ` (${g[k].length})` : "");
  const { heads, rows } = g ? columnsOf(tab, g) : { heads: [], rows: [] };
  const q = filter.trim().toLowerCase();
  const shown = q === "" ? rows : rows.filter((r) => r.cells.some((c) => String(c ?? "").toLowerCase().includes(q)));

  const remove = (item: GlossaryItem) => {
    setConfirmId(null);
    del.mutate(
      { id: item.id, version: item.version },
      {
        onSuccess: () => setNotice(null),
        onError: (e) => {
          const code = e instanceof ApiRequestError ? e.code : "";
          setNotice({ kind: "error", text: code === "IN_USE" ? (tab === "words" ? t.inUse : t.inUseGeneric) : code === "VERSION_CONFLICT" ? t.versionConflict : t.deleteFailed });
        },
      },
    );
  };

  return (
    <section>
      <h1>{t.title}</h1>
      <div role="tablist" aria-label={t.tabsLabel} className="chips">
        {KINDS.map((k) => (
          <button
            key={k}
            type="button"
            role="tab"
            aria-selected={k === tab}
            className={k === tab ? "chip active" : "chip"}
            onClick={() => {
              setParams(k === "words" ? {} : { tab: k });
              setFilter("");
              setConfirmId(null);
            }}
          >
            {KIND_LABEL[k]}
            {count(k)}
          </button>
        ))}
      </div>
      <div className="chips">
        <input type="search" aria-label={t.filter} placeholder={t.filterPlaceholder} value={filter} onChange={(e) => setFilter(e.target.value)} />
        {isAdmin ? (
          <>
            <button type="button" onClick={() => setEditing({})}>
              {t.add}
            </button>
            <button type="button" onClick={() => setImporting(true)}>
              {t.importOpen}
            </button>
          </>
        ) : null}
        <button type="button" onClick={() => download.mutate("template")} disabled={download.isPending}>
          {t.template}
        </button>
        <button type="button" onClick={() => download.mutate("xlsx")} disabled={download.isPending}>
          {t.exportXlsx}
        </button>
        <button type="button" onClick={() => download.mutate("csv")} disabled={download.isPending}>
          {t.exportCsv}
        </button>
      </div>
      <div aria-live="polite">
        {notice ? (
          <p role={notice.kind === "error" ? "alert" : "status"} className={notice.kind === "error" ? "state-error" : "muted"}>
            {notice.text}
          </p>
        ) : null}
      </div>
      {list.isPending ? <Loading /> : null}
      {list.isError ? <QueryError error={list.error} onRetry={() => void list.refetch()} /> : null}
      {g && rows.length === 0 ? <p className="state muted">{t.empty}</p> : null}
      {g && rows.length > 0 && shown.length === 0 ? <p className="state muted">{t.noMatch}</p> : null}
      {shown.length > 0 ? (
        <table className="grid" aria-label={KIND_LABEL[tab]}>
          <thead>
            <tr>
              {heads.map((h) => (
                <th key={h}>{h}</th>
              ))}
              {isAdmin ? <th /> : null}
            </tr>
          </thead>
          <tbody>
            {shown.map(({ item, cells }) => (
              <tr key={item.id}>
                {cells.map((c, i) => (
                  <td key={i}>{c ?? ""}</td>
                ))}
                {isAdmin ? (
                  <td>
                    {confirmId === item.id ? (
                      <>
                        <button type="button" aria-label={t.removeConfirm(item.name)} onClick={() => remove(item)} disabled={del.isPending}>
                          {t.removeText}
                        </button>{" "}
                        <button type="button" onClick={() => setConfirmId(null)}>
                          {t.cancel}
                        </button>
                      </>
                    ) : (
                      <>
                        <button type="button" aria-label={t.edit(item.name)} onClick={() => setEditing({ item })}>
                          {t.editText}
                        </button>{" "}
                        <button type="button" aria-label={t.remove(item.name)} onClick={() => setConfirmId(item.id)}>
                          {t.removeText}
                        </button>
                      </>
                    )}
                  </td>
                ) : null}
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {editing && g ? (
        <GlossaryForm
          kind={tab}
          item={editing.item}
          glossary={g}
          onClose={() => setEditing(null)}
          onConflict={() => {
            setEditing(null);
            setNotice({ kind: "error", text: t.versionConflict });
          }}
        />
      ) : null}
      {importing ? (
        <ImportDialog
          onClose={() => setImporting(false)}
          onApplied={() => {
            setImporting(false);
            setNotice({ kind: "ok", text: t.applied });
          }}
        />
      ) : null}
    </section>
  );
}
