import { useState } from "react";
import { Link } from "react-router";
import { Loading, QueryError } from "../../components/QueryError";
import { adminMessages as t, messages } from "../../i18n/messages";
import { urls } from "../../lib/urls";
import { useAdminConnections } from "../../adminQueries";
import { AdminNav } from "./AdminNav";
import { AdapterIcon } from "../../components/AdapterIcon";

export function AdminConnections() {
  const [archived, setArchived] = useState(false);
  const list = useAdminConnections(archived);
  return (
    <section>
      <h1>{messages.connections}</h1>
      <AdminNav />
      <p className="form-actions">
        <Link to={urls.adminNewConnection()}>{t.newConnection}</Link>
        <label className="inline">
          <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> {t.showArchived}
        </label>
      </p>
      {list.isPending ? <Loading /> : null}
      {list.isError ? <QueryError error={list.error} onRetry={() => void list.refetch()} /> : null}
      {list.isSuccess && list.data.connections.length === 0 ? <p className="state muted">{t.noAdminConnections}</p> : null}
      {list.isSuccess && list.data.connections.length > 0 ? (
        <ul className="cards">
          {list.data.connections.map((c) => (
            <li key={c.id} className="card">
              <Link to={urls.settings(c.id)}>
                <strong>{c.name}</strong>
              </Link>{" "}
              {c.archivedAt ? <span className="badge">{t.archivedBadge}</span> : null}
              <div className="muted">
                <AdapterIcon adapterId={c.adapterId} /> {c.adapterId} · {c.host}:{c.port}/{c.databaseName}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
