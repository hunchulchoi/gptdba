import { Link } from "react-router";
import { Loading, QueryError } from "../../components/QueryError";
import { compareMessages as t } from "../../i18n/messages";
import { urls } from "../../lib/urls";
import { useComparisons, useConnections } from "../../queries";

const when = (iso: string) => new Date(iso).toLocaleString("ko-KR");

export function CompareList() {
  const list = useComparisons();
  const connections = useConnections();
  const names = new Map((connections.data?.connections ?? []).map((c) => [c.id, c.name]));
  const nameOf = (id: string) => names.get(id) ?? t.unknownConnection;
  return (
    <section>
      <h1>{t.listTitle}</h1>
      <p>
        <Link to={urls.compareNew()}>{t.create}</Link>
      </p>
      {list.isPending ? (
        <Loading />
      ) : list.isError ? (
        <QueryError error={list.error} onRetry={() => void list.refetch()} />
      ) : list.data.comparisons.length === 0 ? (
        <p className="state muted">{t.empty}</p>
      ) : (
        <table className="grid">
          <thead>
            <tr>
              <th>{t.colName}</th>
              <th>{t.colPair}</th>
              <th>{t.colCreator}</th>
              <th>{t.colUpdated}</th>
            </tr>
          </thead>
          <tbody>
            {list.data.comparisons.map((c) => (
              <tr key={c.id}>
                <td>
                  <Link to={urls.comparison(c.id)}>{c.name}</Link>
                </td>
                <td>
                  {nameOf(c.baseConnectionId)} → {nameOf(c.targetConnectionId)}
                </td>
                <td>{c.createdBy?.displayName ?? t.unknownCreator}</td>
                <td>{when(c.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
