import { Link, useSearchParams } from "react-router";
import { Loading, QueryError, isStatus } from "../../components/QueryError";
import { changeMessages as t } from "../../i18n/messages";
import { urls } from "../../lib/urls";
import { UUID, useChanges, useConnection, useObjectChanges, usePublishedCollections, useRegisterTab } from "../../queries";
import { useRouteIds } from "../../routeIds";
import { ChangeDetail } from "./ChangeDetail";
import { ChangeFilters, ChangeObjectList, Picker, collectionOptions } from "./ChangeParts";
import { ChangesNotes } from "./ChangesNotes";

const norm = (raw: string | null) => (raw ? raw.toLowerCase() : undefined);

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
        <ChangeFilters
          label={t.summaryLabel}
          summary={s}
          change={change}
          kinds={kinds}
          filtered={Boolean(change) || kinds.length > 0}
          headline={t.summary(s.added, s.removed, s.changed)}
          unchangedText={t.unchanged(s.unchanged)}
          onChange={(c) => update({ change: change === c ? undefined : c, object: undefined })}
          onKind={toggleKind}
        />
        <div className="chg-layout">
          <section aria-label={t.list} className="chg-list">
            {objects.length === 0 ? <p className="state muted">{t.noMatch}</p> : null}
            <ChangeObjectList objects={objects} selected={object} hrefFor={(id) => urls.changes(cid, { from, to, kind, change, object: id })} />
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
        <Picker label={t.from} value={from ?? head?.from.id} opts={collectionOptions(published.data, head?.from)} onChange={(v) => update({ from: v, to: to ?? head?.to.id, object: undefined })} />
        <Picker label={t.to} value={to ?? head?.to.id} opts={collectionOptions(published.data, head?.to)} onChange={(v) => update({ from: from ?? head?.from.id, to: v, object: undefined })} />
      </div>
      {body}
      <ChangesNotes />
    </section>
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
