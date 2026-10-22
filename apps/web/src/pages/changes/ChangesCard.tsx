import { Link } from "react-router";
import { changeMessages as t } from "../../i18n/messages";
import { urls } from "../../lib/urls";
import { useChangesSummary } from "../../queries";

/** Overview card "지난 수집 이후 변경". Silent while loading, on errors, without a published run and for a first collection. */
export function ChangesCard({ cid }: { cid: string }) {
  const q = useChangesSummary(cid);
  if (!q.isSuccess || q.data.from.id === q.data.to.id) {
    return null;
  }
  const { added, removed, changed } = q.data.summary;
  const total = added + removed + changed;
  return (
    <section aria-label={t.cardTitle}>
      <h2>{t.cardTitle}</h2>
      <div data-testid="changes-card" className="card">
        <p>{total === 0 ? t.none : t.summary(added, removed, changed)}</p>
        <p>
          <Link to={urls.changes(cid, { from: q.data.from.id, to: q.data.to.id })}>{t.viewAll}</Link>
        </p>
      </div>
    </section>
  );
}
