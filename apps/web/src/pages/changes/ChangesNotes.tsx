import { Link } from "react-router";
import { changeMessages as t } from "../../i18n/messages";

/** What a diff does not cover. `historyHref` links the overlay history tab where one exists. */
export function ChangesNotes({ historyHref }: { historyHref?: string }) {
  return (
    <div className="muted chg-notes">
      <p>
        {t.overlayNote}
        {historyHref ? (
          <>
            {" "}
            <Link to={historyHref}>{t.historyLink}</Link>
          </>
        ) : null}
      </p>
      <p>{t.bodyNote}</p>
    </div>
  );
}
