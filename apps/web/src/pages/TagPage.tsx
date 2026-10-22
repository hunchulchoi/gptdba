import { Link } from "react-router";
import { Loading, QueryError } from "../components/QueryError";
import { kindLabels, messages } from "../i18n/messages";
import { urls } from "../lib/urls";
import { useTaggedObjects } from "../overlayQueries";
import { useRegisterTab } from "../queries";
import { useRouteIds } from "../routeIds";

const shortId = (id: string) => id.replace(/^[a-z]+:/, "");

/** Objects carrying one tag; tagged objects missing from the latest collection are listed apart (their overlay is kept). */
export function TagPage() {
  const { cid = "", tag = "" } = useRouteIds();
  const tagged = useTaggedObjects(cid, tag);
  useRegisterTab(messages.tagPageTitle(tag));
  return (
    <section>
      <p className="crumbs">
        <Link to={urls.connection(cid)}>{messages.backToConnection}</Link>
      </p>
      <h1>{messages.tagPageTitle(tag)}</h1>
      {tagged.isPending ? <Loading /> : null}
      {tagged.isError ? <QueryError error={tagged.error} onRetry={() => void tagged.refetch()} /> : null}
      {tagged.isSuccess && tagged.data.objects.length === 0 && tagged.data.missingObjectIds.length === 0 ? <p className="state muted">{messages.tagNoObjects}</p> : null}
      {tagged.isSuccess && tagged.data.objects.length > 0 ? (
        <ul className="plain results">
          {tagged.data.objects.map((o) => (
            <li key={o.id} className="result">
              <Link to={urls.object(cid, o.id)}>{o.name}</Link> <span className="badge">{kindLabels[o.kind] ?? o.kind}</span> <span className="muted">{o.schemaName}</span>
              {o.comment ? <div className="muted">{o.comment}</div> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {tagged.isSuccess && tagged.data.missingObjectIds.length > 0 ? (
        <section aria-label={messages.tagMissing}>
          <h2>{messages.tagMissing}</h2>
          <ul className="plain">
            {tagged.data.missingObjectIds.map((id) => (
              <li key={id} className="muted">
                {shortId(id)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </section>
  );
}
