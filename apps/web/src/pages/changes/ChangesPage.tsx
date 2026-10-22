import { Link, useSearchParams } from "react-router";
import type { CollectionRefDto, CollectionSummaryDto } from "@gptdba/core";
import { Loading, QueryError, isStatus } from "../../components/QueryError";
import { changeMessages as t, kindLabels } from "../../i18n/messages";
import { KIND_ORDER } from "../../lib/levels";
import { urls } from "../../lib/urls";
import { UUID, useChanges, useConnection, useObjectChanges, usePublishedCollections, useRegisterTab } from "../../queries";
import { useRouteIds } from "../../routeIds";
import { ChangeBadge, ChangeDetail } from "./ChangeDetail";
import { ChangesNotes } from "./ChangesNotes";

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("ko-KR") : "");
const norm = (raw: string | null) => (raw ? raw.toLowerCase() : undefined);

interface Option {
  id: string;
  label: string;
}

/** Published collections as picker options; a collection outside the loaded history (e.g. via URL) is still selectable. */
function options(published: CollectionSummaryDto[] | undefined, ref: CollectionRefDto | undefined): Option[] {
  const list = (published ?? []).map((c) => ({ id: c.id, label: t.collectionOption(when(c.finishedAt ?? c.publishedAt), c.counts?.objects) }));
  if (ref && !list.some((o) => o.id === ref.id)) {
    list.push({ id: ref.id, label: t.collectionOption(when(ref.finishedAt), undefined) });
  }
  return list;
}

export function ChangesPage() {
  const { cid = "" } = useRouteIds();
  const [params, setParams] = useSearchParams();
  const connection = useConnection(cid).data;
  useRegisterTab(connection ? t.tabTitle(connection.name) : undefined);

  const from = norm(params.get("from"));
  const to = norm(params.get("to"));
  const kind = params.get("kind") || undefined;
  const change = params.get("change") || undefined;
  const object = params.get("object") || undefined;
  const valid = (from === undefined || UUID.test(from)) && (to === undefined || UUID.test(to));

  const published = usePublishedCollections(cid);
  const changes = useChanges(cid, { from, to, kind, change }, valid);

  /** Pushes a new history entry so the browser back button restores the previous view. */
  const update = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next);
  };

  const head = changes.data?.pages[0];
  const objects = changes.data?.pages.flatMap((p) => p.objects) ?? [];
  const kinds = kind ? kind.split(",").filter(Boolean) : [];
  const toggleKind = (k: string) => update({ kind: (kinds.includes(k) ? kinds.filter((x) => x !== k) : [...kinds, k]).join(",") || undefined });
  const reversed = head !== undefined && head.from.finishedAt !== null && head.to.finishedAt !== null && new Date(head.from.finishedAt) > new Date(head.to.finishedAt);
  const sameRun = head !== undefined && head.from.id === head.to.id;

  let body;
  if (!valid) {
    body = <p role="alert" className="state state-error">{t.invalidParam}</p>;
  } else if (changes.isError) {
    body = isStatus(changes.error, 404) ? (
      <p role="alert" className="state state-error">{t.notFound}</p>
    ) : (
      <QueryError error={changes.error} onRetry={() => void changes.refetch()} />
    );
  } else if (!head) {
    body = <Loading />;
  } else if (sameRun) {
    body = <p className="state muted">{from === undefined && to === undefined ? t.noPrevious : t.same}</p>;
  } else {
    const s = head.summary;
    body = (
      <>
        {reversed ? <p role="status" className="banner">{t.reversed}</p> : null}
        <section aria-label={t.summaryLabel} className="chg-summary">
          <p>
            {t.summary(s.added, s.removed, s.changed)}
            {change || kinds.length > 0 ? <span className="muted"> ({t.summaryUnfiltered})</span> : null}
          </p>
          <div role="group" aria-label={t.filterChange} className="chips">
            {(["added", "removed", "changed"] as const).map((c) => (
              <button key={c} type="button" className="chip" aria-pressed={change === c} onClick={() => update({ change: change === c ? undefined : c, object: undefined })}>
                {t[c]} {s[c]}
              </button>
            ))}
          </div>
          <div role="group" aria-label={t.filterKind} className="chips">
            {KIND_ORDER.map((k) => (
              <button key={k} type="button" className="chip" aria-pressed={kinds.includes(k)} onClick={() => toggleKind(k)}>
                {kindLabels[k]}
              </button>
            ))}
          </div>
          <p className="muted">{t.unchanged(s.unchanged)}</p>
        </section>
        <div className="chg-layout">
          <section aria-label={t.list} className="chg-list">
            {objects.length === 0 ? <p className="state muted">{t.noMatch}</p> : null}
            <ul className="plain">
              {objects.map((o) => (
                <li key={o.objectId} className={o.objectId === object ? "chg-item selected" : "chg-item"}>
                  <Link to={urls.changes(cid, { from, to, kind, change, object: o.objectId })} aria-current={o.objectId === object ? "true" : undefined}>
                    <span className="badge">{kindLabels[o.kind] ?? o.kind}</span> {o.schemaName}.{o.name}
                  </Link>{" "}
                  <ChangeBadge change={o.change} />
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
            {changes.hasNextPage ? (
              <button type="button" onClick={() => void changes.fetchNextPage()} disabled={changes.isFetchingNextPage}>
                {t.more}
              </button>
            ) : null}
          </section>
          <section aria-label={t.objectFields} className="chg-panel">
            {object ? <ObjectDetail cid={cid} oid={object} from={head.from.id} to={head.to.id} /> : <p className="state muted">{t.selectObject}</p>}
          </section>
        </div>
      </>
    );
  }

  return (
    <section>
      <p className="crumbs">
        <Link to={urls.connection(cid)}>←</Link>
      </p>
      <h1>{t.pageTitle}</h1>
      <div role="group" aria-label={t.pickersLabel} className="chg-pickers">
        <Picker label={t.from} value={from ?? head?.from.id} opts={options(published.data, head?.from)} onChange={(v) => update({ from: v, to: to ?? head?.to.id, object: undefined })} />
        <Picker label={t.to} value={to ?? head?.to.id} opts={options(published.data, head?.to)} onChange={(v) => update({ from: from ?? head?.from.id, to: v, object: undefined })} />
      </div>
      {body}
      <ChangesNotes />
    </section>
  );
}

function Picker({ label, value, opts, onChange }: { label: string; value: string | undefined; opts: Option[]; onChange: (v: string) => void }) {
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

function ObjectDetail({ cid, oid, from, to }: { cid: string; oid: string; from: string; to: string }) {
  const q = useObjectChanges(cid, oid, { from, to });
  if (q.isPending) {
    return <Loading />;
  }
  if (q.isError) {
    return isStatus(q.error, 404) ? <p className="state muted">{t.objectNoChange}</p> : <QueryError error={q.error} onRetry={() => void q.refetch()} />;
  }
  return <ChangeDetail data={q.data} />;
}
