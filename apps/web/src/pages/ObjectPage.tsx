import { Link } from "react-router";
import { useRouteIds } from "../routeIds";
import { Loading, QueryError, isStatus } from "../components/QueryError";
import { kindLabels, messages } from "../i18n/messages";
import { RELATIONAL_KINDS } from "../lib/levels";
import { urls } from "../lib/urls";
import { useCollectionParam, useColumns, useObject, useRegisterTab } from "../queries";

export function ObjectPage() {
  const { cid = "", oid = "" } = useRouteIds();
  const col = useCollectionParam();
  const detail = useObject(cid, oid, col);
  const kind = detail.data?.object.kind;
  const columns = useColumns(cid, oid, col, kind !== undefined && RELATIONAL_KINDS.includes(kind));
  useRegisterTab(detail.data?.object.name);

  if (detail.isPending) {
    return <Loading />;
  }
  if (detail.isError) {
    return (
      <div>
        <QueryError error={detail.error} notFound={messages.objectNotInCollection} onRetry={() => void detail.refetch()} />
        {isStatus(detail.error, 404) ? <Link to={urls.connection(cid, col)}>{messages.backToConnection}</Link> : null}
      </div>
    );
  }
  const { object, overlay, effectiveComment } = detail.data;
  return (
    <section>
      <p className="crumbs">
        <Link to={urls.connection(cid, col)}>{messages.backToConnection}</Link>
      </p>
      <h1>{object.name}</h1>
      <dl className="props">
        <dt>{messages.kind}</dt>
        <dd>{kindLabels[object.kind] ?? object.kind}</dd>
        <dt>{messages.schema}</dt>
        <dd>
          <Link to={urls.schema(cid, object.schemaId, col)}>{object.schemaName}</Link>
        </dd>
        <dt>{messages.comment}</dt>
        <dd>{effectiveComment ?? <span className="muted">{messages.none}</span>}</dd>
        <dt>{messages.tags}</dt>
        <dd>
          {overlay && overlay.tags.length > 0 ? (
            <ul className="tags">
              {overlay.tags.map((t) => (
                <li key={t} className="badge">
                  {t}
                </li>
              ))}
            </ul>
          ) : (
            <span className="muted">{messages.none}</span>
          )}
        </dd>
      </dl>
      {RELATIONAL_KINDS.includes(object.kind) ? (
        <>
          <h2>{messages.columns}</h2>
          {columns.isPending ? <Loading /> : null}
          {columns.isError ? <QueryError error={columns.error} onRetry={() => void columns.refetch()} /> : null}
          {columns.isSuccess && columns.data.columns.length === 0 ? <p className="state muted">{messages.noColumns}</p> : null}
          {columns.isSuccess && columns.data.columns.length > 0 ? (
            <table className="grid">
              <thead>
                <tr>
                  <th>#</th>
                  <th>{messages.colName}</th>
                  <th>{messages.colType}</th>
                  <th>{messages.colNullable}</th>
                  <th>{messages.colDefault}</th>
                  <th>{messages.colComment}</th>
                </tr>
              </thead>
              <tbody>
                {columns.data.columns.map((c) => (
                  <tr key={c.id}>
                    <td>{c.ordinal}</td>
                    <td>{c.name}</td>
                    <td>{c.dataType}</td>
                    <td>{c.nullable ? messages.yes : messages.no}</td>
                    <td>{c.defaultValue ?? ""}</td>
                    <td>{c.effectiveComment ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
