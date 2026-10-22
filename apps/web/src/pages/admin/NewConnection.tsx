import { useNavigate } from "react-router";
import { adminMessages as t } from "../../i18n/messages";
import { urls } from "../../lib/urls";
import { AdminNav } from "./AdminNav";
import { ConnectionForm } from "./ConnectionForm";

export function NewConnection() {
  const navigate = useNavigate();
  return (
    <section>
      <h1>{t.newConnection}</h1>
      <AdminNav />
      <p className="muted">{t.testBeforeSave}</p>
      <ConnectionForm onSaved={(saved) => navigate(urls.settings(saved.id))} />
    </section>
  );
}
