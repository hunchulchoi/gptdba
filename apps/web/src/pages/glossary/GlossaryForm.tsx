import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { GlossaryDomainDto, GlossaryResponse, GlossaryTermDto, GlossaryWordDto } from "@gptdba/core";
import type { GlossaryKind } from "../../api/endpoints";
import { ApiRequestError } from "../../api/http";
import { glossaryMessages as t } from "../../i18n/messages";
import { useSaveGlossaryItem } from "../../glossaryQueries";

export type GlossaryItem = GlossaryWordDto | GlossaryDomainDto | GlossaryTermDto;
export const KIND_LABEL: Record<GlossaryKind, string> = { words: t.tabWords, domains: t.tabDomains, terms: t.tabTerms };

const splitList = (s: string, sep: RegExp) => s.split(sep).map((x) => x.trim()).filter((x) => x !== "");
const optional = (s: string) => (s.trim() === "" ? undefined : s.trim());
const optNumber = (s: string) => (s.trim() === "" ? undefined : Number(s));

interface Props {
  kind: GlossaryKind;
  /** Undefined = add. */
  item?: GlossaryItem;
  glossary: GlossaryResponse;
  onClose: () => void;
  /** 409 VERSION_CONFLICT: the dialog closes and the page reloads the glossary. */
  onConflict: () => void;
}

/** Add/edit dialog for one glossary entry; kind-specific fields. */
export function GlossaryForm({ kind, item, glossary, onClose, onConflict }: Props) {
  const id = useId();
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);
  const w = kind === "words" ? (item as GlossaryWordDto | undefined) : undefined;
  const d = kind === "domains" ? (item as GlossaryDomainDto | undefined) : undefined;
  const tm = kind === "terms" ? (item as GlossaryTermDto | undefined) : undefined;
  const [name, setName] = useState(item?.name ?? "");
  const [description, setDescription] = useState(item?.description ?? "");
  const [abbr, setAbbr] = useState(w?.abbreviation ?? "");
  const [english, setEnglish] = useState(w?.englishName ?? "");
  const [synonyms, setSynonyms] = useState(w?.synonyms.join(", ") ?? "");
  const [classWord, setClassWord] = useState(w?.isClassWord ?? false);
  const [group, setGroup] = useState(d?.group ?? "");
  const [dataType, setDataType] = useState(d?.dataType ?? "");
  const [length, setLength] = useState(d?.length === undefined ? "" : String(d.length));
  const [scale, setScale] = useState(d?.scale === undefined ? "" : String(d.scale));
  const [columnName, setColumnName] = useState(tm?.columnName ?? "");
  const [wordNames, setWordNames] = useState(tm ? tm.wordIds.map((x) => glossary.words.find((y) => y.id === x)?.name ?? x).join(" ") : "");
  const [domainId, setDomainId] = useState(tm?.domainId ?? "");
  const [error, setError] = useState<string | null>(null);
  const save = useSaveGlossaryItem(kind);

  const build = (): Record<string, unknown> | null => {
    if (kind === "words") {
      return { name: name.trim(), abbreviation: abbr.trim().toUpperCase(), englishName: optional(english), description: optional(description), synonyms: splitList(synonyms.toUpperCase(), /,/), isClassWord: classWord };
    }
    if (kind === "domains") {
      return { name: name.trim(), group: group.trim(), dataType: dataType.trim(), length: optNumber(length), scale: optNumber(scale), description: optional(description) };
    }
    const names = splitList(wordNames, /[\s,]+/);
    const ids = names.map((n) => glossary.words.find((x) => x.name === n)?.id);
    const unknown = names.filter((_, i) => ids[i] === undefined);
    if (unknown.length > 0) {
      setError(t.unknownWords(unknown));
      return null;
    }
    return { name: name.trim(), columnName: columnName.trim().toUpperCase(), wordIds: ids as string[], domainId: domainId || undefined, description: optional(description) };
  };

  const submit = () => {
    setError(null);
    const body = build();
    if (!body) return;
    save.mutate(
      { id: item?.id, body: item ? { ...body, expectedVersion: item.version } : body },
      {
        onSuccess: onClose,
        onError: (e) => {
          if (e instanceof ApiRequestError && e.status === 409 && e.code === "VERSION_CONFLICT") onConflict();
          else setError(t.saveFailed(e instanceof ApiRequestError ? e.message : undefined));
        },
      },
    );
  };

  const field = (label: string, control: ReactNode, hint?: string) => (
    <p>
      <label>
        {label} {control}
      </label>
      {hint ? <span className="muted"> ({hint})</span> : null}
    </p>
  );
  const text = (value: string, set: (v: string) => void, extra: Record<string, unknown> = {}) => <input value={value} onChange={(e) => set(e.target.value)} {...extra} />;
  const kindLabel = KIND_LABEL[kind];
  return (
    <div className="dialog-backdrop" onKeyDown={(e) => e.key === "Escape" && !save.isPending && onClose()}>
      <form
        className="dialog card"
        role="dialog"
        aria-modal="true"
        aria-labelledby={`${id}-title`}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <h2 id={`${id}-title`}>{item ? t.editTitle(kindLabel) : t.addTitle(kindLabel)}</h2>
        {field(t.fieldName, <input ref={first} required value={name} maxLength={100} onChange={(e) => setName(e.target.value)} />)}
        {kind === "words" ? (
          <>
            {field(t.fieldAbbr, text(abbr, setAbbr, { required: true, maxLength: 50 }))}
            {field(t.fieldEnglish, text(english, setEnglish))}
            {field(t.fieldSynonyms, text(synonyms, setSynonyms), t.fieldSynonymsHint)}
            {field(t.fieldClassWord, <input type="checkbox" checked={classWord} onChange={(e) => setClassWord(e.target.checked)} />)}
          </>
        ) : null}
        {kind === "domains" ? (
          <>
            {field(t.fieldGroup, text(group, setGroup, { required: true }))}
            {field(t.fieldDataType, text(dataType, setDataType, { required: true }))}
            {field(t.fieldLength, text(length, setLength, { type: "number", min: 0 }))}
            {field(t.fieldScale, text(scale, setScale, { type: "number", min: 0 }))}
          </>
        ) : null}
        {kind === "terms" ? (
          <>
            {field(t.fieldColumnName, text(columnName, setColumnName, { required: true }))}
            {field(t.fieldWords, text(wordNames, setWordNames, { required: true }), t.fieldWordsHint)}
            {field(
              t.fieldDomain,
              <select value={domainId} onChange={(e) => setDomainId(e.target.value)}>
                <option value="">{t.noDomain}</option>
                {glossary.domains.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>,
            )}
          </>
        ) : null}
        {field(t.fieldDescription, text(description, setDescription))}
        {error ? (
          <p role="alert" className="state-error">
            {error}
          </p>
        ) : null}
        <p className="form-actions">
          <button type="submit" disabled={save.isPending}>
            {save.isPending ? t.saving : t.save}
          </button>
          <button type="button" onClick={onClose}>
            {t.cancel}
          </button>
        </p>
      </form>
    </div>
  );
}
