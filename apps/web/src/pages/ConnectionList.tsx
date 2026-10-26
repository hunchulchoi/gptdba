import { Link } from "react-router";
import { QueryError, Loading } from "../components/QueryError";
import { adminMessages, levelLabels, messages } from "../i18n/messages";
import { urls } from "../lib/urls";
import { useConnections, useMe } from "../queries";
import { AdapterIcon } from "../components/AdapterIcon";

export function ConnectionList() {
  const connections = useConnections();
  const me = useMe();
  if (connections.isPending) {
    return <Loading />;
  }
  if (connections.isError) {
    return <QueryError error={connections.error} onRetry={() => void connections.refetch()} />;
  }
  const list = connections.data.connections;
  const levelOf = (id: string) => (me.data?.user.isSystemAdmin ? "admin" : me.data?.connections.find((c) => c.connectionId.toLowerCase() === id.toLowerCase())?.level);
  return (
    <section>
      <h1>{messages.connections}</h1>
      {list.length === 0 ? (
        <>
          <p className="state muted">{messages.noConnections}</p>
          {me.data?.user.isSystemAdmin ? <Link to={urls.adminNewConnection()}>{adminMessages.createConnectionCta}</Link> : null}
        </>
      ) : (
        <ul className="cards">
          {list.map((c) => {
            const level = levelOf(c.id);
            return (
              <li key={c.id} className="card">
                <Link to={urls.connection(c.id)}>
                  <strong>{c.name}</strong>
                </Link>
                <div className="muted">
                  <AdapterIcon adapterId={c.adapterId} /> {c.adapterId} · {c.host}:{c.port}/{c.databaseName}
                </div>
                {level ? <span className="badge">{levelLabels[level] ?? level}</span> : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
