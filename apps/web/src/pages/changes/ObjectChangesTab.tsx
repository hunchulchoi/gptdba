import { Link } from "react-router";
import { Loading, QueryError, isStatus } from "../../components/QueryError";
import { changeMessages as t } from "../../i18n/messages";
import { urls } from "../../lib/urls";
import { useObjectChanges, usePublishedCollections } from "../../queries";
import { ChangeDetail } from "./ChangeDetail";
import { ChangesNotes } from "./ChangesNotes";

/** The object's diff between the latest two collections; a pinned view compares that collection with its predecessor. */
export function ObjectChangesTab({ cid, oid, col, historyHref }: { cid: string; oid: string; col: string | undefined; historyHref: string }) {
  const published = usePublishedCollections(cid);
  // Published list is newest first: the predecessor of a pinned collection is the next entry.
  let range: { from?: string; to?: string } = {};
  let blocked: string | null = null;
  if (col !== undefined) {
    if (published.isSuccess) {
      const at = published.data.findIndex((c) => c.id === col);
      const prev = at >= 0 ? published.data[at + 1] : undefined;
      if (prev) {
        range = { from: prev.id, to: col };
      } else {
        blocked = t.noPreviousForPinned;
      }
    }
  }
  const waiting = col !== undefined && published.isPending;
  const q = useObjectChanges(cid, oid, range, !waiting && blocked === null && !(col !== undefined && published.isError));
  let body;
  if (col !== undefined && published.isError) {
    body = <QueryError error={published.error} onRetry={() => void published.refetch()} />;
  } else if (blocked) {
    body = <p className="state muted">{blocked}</p>;
  } else if (waiting || q.isPending) {
    body = <Loading />;
  } else if (q.isError) {
    // The object exists in the viewed collection; a 404 here means it is not part of the diff, i.e. unchanged.
    body = isStatus(q.error, 404) ? <p className="state muted">{t.objectNoChange}</p> : <QueryError error={q.error} onRetry={() => void q.refetch()} />;
  } else if (q.data.unchanged) {
    body = <p className="state muted">{t.none}</p>;
  } else if (q.data.from.id === q.data.to.id) {
    body = <p className="state muted">{t.noPrevious}</p>;
  } else if (q.data.object.change === "changed" && q.data.objectFields.length === 0 && q.data.columns.length === 0 && q.data.keys.length === 0) {
    body = <p className="state muted">{t.none}</p>;
  } else {
    body = (
      <>
        {col !== undefined ? <p className="muted">{t.pinnedCompare}</p> : null}
        <ChangeDetail data={q.data} />
        <p>
          <Link to={urls.changes(cid, { from: q.data.from.id, to: q.data.to.id, object: oid })}>{t.openChanges}</Link>
        </p>
      </>
    );
  }
  return (
    <div>
      {body}
      <ChangesNotes historyHref={historyHref} />
    </div>
  );
}
