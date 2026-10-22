import { Link } from "react-router";
import { messages } from "../i18n/messages";

export function NotFound() {
  return (
    <section>
      <p className="state">{messages.pageNotFound}</p>
      <Link to="/">{messages.goHome}</Link>
    </section>
  );
}
