import { Link, useLocation } from "react-router";
import { adminMessages as t } from "../../i18n/messages";
import { urls } from "../../lib/urls";

export function AdminNav() {
  const path = useLocation().pathname;
  const users = path.startsWith("/admin/users");
  return (
    <nav className="objtabs" aria-label={t.adminNav}>
      <Link to={urls.adminConnections()} className={users ? undefined : "active"} aria-current={users ? undefined : "page"}>
        {t.adminConnections}
      </Link>
      <Link to={urls.adminUsers()} className={users ? "active" : undefined} aria-current={users ? "page" : undefined}>
        {t.adminUsers}
      </Link>
    </nav>
  );
}
