import { Link } from "react-router";
import { useRouteIds } from "../routeIds";
import { groupByKind } from "../components/Tree";
import { Loading, QueryError } from "../components/QueryError";
import { kindLabels, messages } from "../i18n/messages";
import { urls } from "../lib/urls";
import { useCollectionParam, useObjects, useRegisterTab, useSchemas } from "../queries";

export function SchemaPage() {
  const { cid = "", schema = "" } = useRouteIds();
  const col = useCollectionParam();
  const schemas = useSchemas(cid, col);
  const objects = useObjects(cid, schema, col);
  const name = schemas.data?.schemas.find((s) => s.id === schema)?.name ?? (schemas.isSuccess ? schema : undefined);
  useRegisterTab(name);

  const body = () => {
    if (objects.isPending) {
      return <Loading />;
    }
    if (objects.isError) {
      return <QueryError error={objects.error} notFound={messages.schemaNotInCollection} onRetry={() => void objects.refetch()} />;
    }
    const all = objects.data.pages.flatMap((p) => p.objects);
    if (all.length === 0) {
      return <p className="state muted">{messages.noObjects}</p>;
    }
    return (
      <>
        {groupByKind(all).map((group) => (
          <section key={group.kind}>
            <h3>{kindLabels[group.kind]}</h3>
            <span className="muted">{group.objects.length}</span>
            <ul className="plain">
              {group.objects.map((o) => (
                <li key={o.id}>
                  <Link to={urls.object(cid, o.id, col)}>{o.name}</Link>
                  {o.comment ? <span className="muted"> — {o.comment}</span> : null}
                </li>
              ))}
            </ul>
          </section>
        ))}
        {objects.hasNextPage ? (
          <button type="button" onClick={() => void objects.fetchNextPage()} disabled={objects.isFetchingNextPage}>
            {messages.loadMore}
          </button>
        ) : null}
      </>
    );
  };

  return (
    <section>
      <p className="crumbs">
        <Link to={urls.connection(cid, col)}>{messages.backToConnection}</Link>
      </p>
      <h1>{name ?? schema}</h1>
      {body()}
    </section>
  );
}
