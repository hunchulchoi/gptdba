import type { ReactNode } from "react";
import { Link } from "react-router";
import type { ChangeKind, CollectionRefDto, CollectionSummaryDto, ObjectChangeSummaryDto } from "@gptdba/core";
import { changeMessages as t, kindLabels } from "../../i18n/messages";
import { KIND_ORDER } from "../../lib/levels";
import { ChangeBadge, changeLabels, type ChangeLabels } from "./ChangeDetail";

/** Building blocks shared by the changes page (GPTWEB-23) and the environment comparison page (GPTWEB-27). */

export const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("ko-KR") : "");

export interface Option {
  id: string;
  label: string;
}

/** Published collections as picker options; a collection outside the loaded history (e.g. via URL) is still selectable. */
export function collectionOptions(published: CollectionSummaryDto[] | undefined, ref: CollectionRefDto | undefined): Option[] {
  const list = (published ?? []).map((c) => ({ id: c.id, label: t.collectionOption(when(c.finishedAt ?? c.publishedAt), c.counts?.objects) }));
  if (ref && !list.some((o) => o.id === ref.id)) {
    list.push({ id: ref.id, label: t.collectionOption(when(ref.finishedAt), undefined) });
  }
  return list;
}

export function Picker({ label, value, opts, onChange }: { label: string; value: string | undefined; opts: Option[]; onChange: (v: string) => void }) {
  return (
    <label>
      {label}{" "}
      <select value={value ?? ""} onChange={(e) => onChange(e.target.value)}>
        {value === undefined ? <option value="" /> : null}
        {opts.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** Count chips per change kind plus kind chips. The caller decides what the URL does with a click. */
export function ChangeFilters({
  label,
  summary,
  labels = changeLabels,
  change,
  kinds,
  filtered,
  onChange,
  onKind,
  headline,
  unchangedText,
}: {
  label: string;
  summary: { added: number; removed: number; changed: number };
  labels?: ChangeLabels;
  change: string | undefined;
  kinds: string[];
  filtered: boolean;
  onChange: (c: ChangeKind) => void;
  onKind: (k: string) => void;
  /** Sentence above the chips (omit when the chips carry the counts). */
  headline?: ReactNode;
  unchangedText: string;
}) {
  return (
    <section aria-label={label} className="chg-summary">
      {headline !== undefined ? (
        <p>
          {headline}
          {filtered ? <span className="muted"> ({t.summaryUnfiltered})</span> : null}
        </p>
      ) : null}
      <div role="group" aria-label={t.filterChange} className="chips">
        {(["added", "removed", "changed"] as const).map((c) => (
          <button key={c} type="button" className="chip" aria-pressed={change === c} onClick={() => onChange(c)}>
            {labels[c]} {summary[c]}
          </button>
        ))}
      </div>
      <div role="group" aria-label={t.filterKind} className="chips">
        {KIND_ORDER.map((k) => (
          <button key={k} type="button" className="chip" aria-pressed={kinds.includes(k)} onClick={() => onKind(k)}>
            {kindLabels[k]}
          </button>
        ))}
      </div>
      <p className="muted">{unchangedText}</p>
    </section>
  );
}

export function ChangeObjectList({ objects, selected, hrefFor, labels = changeLabels }: { objects: ObjectChangeSummaryDto[]; selected: string | undefined; hrefFor: (objectId: string) => string; labels?: ChangeLabels }) {
  return (
    <ul className="plain">
      {objects.map((o) => (
        <li key={o.objectId} className={o.objectId === selected ? "chg-item selected" : "chg-item"}>
          <Link to={hrefFor(o.objectId)} aria-current={o.objectId === selected ? "true" : undefined}>
            <span className="badge">{kindLabels[o.kind] ?? o.kind}</span> {o.schemaName}.{o.name}
          </Link>{" "}
          <ChangeBadge change={o.change} labels={labels} />
          {o.change === "changed" ? (
            <span className="muted chg-counts">
              {" "}
              {o.columns.added + o.columns.removed + o.columns.changed > 0 ? <span>{t.columnsCount(o.columns.added, o.columns.removed, o.columns.changed)}</span> : null}{" "}
              {o.keys.added + o.keys.removed + o.keys.changed > 0 ? <span>{t.keysCount(o.keys.added, o.keys.removed, o.keys.changed)}</span> : null}
            </span>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
