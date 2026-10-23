import type { PreviewResponse } from "@gptdba/core";
import { Loading, QueryError } from "../../components/QueryError";
import { sensitiveMessages as t } from "../../i18n/messages";
import { usePreview } from "../../sensitiveQueries";

/** Row preview; cells of columns the server masked (confirmed sensitive, viewer is not admin) are greyed. */
export function PreviewGrid({ data }: { data: PreviewResponse }) {
  const masked = new Set(data.maskedColumns ?? []);
  return (
    <>
      <table className="grid">
        <thead>
          <tr>
            {data.columns.map((c) => (
              <th key={c} scope="col" className={masked.has(c) ? "masked" : undefined}>
                {c}
                {masked.has(c) ? <span className="muted" title={t.previewMasked}> 🔒{t.previewMaskedHeader}</span> : null}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((row, i) => (
            <tr key={i}>
              {row.map((v, j) =>
                masked.has(data.columns[j]) ? (
                  <td key={j} className="masked" title={t.previewMasked}>
                    {v}
                  </td>
                ) : (
                  <td key={j}>{v}</td>
                ),
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {data.rows.length === 0 ? <p className="state muted">{t.previewEmpty}</p> : null}
      {data.truncated ? <p className="state muted">{t.previewTruncated}</p> : null}
    </>
  );
}

export function PreviewTab({ cid, oid, col }: { cid: string; oid: string; col: string | undefined }) {
  const q = usePreview(cid, oid, col);
  if (q.isPending) return <Loading />;
  if (q.isError) return <QueryError error={q.error} onRetry={() => void q.refetch()} />;
  return <PreviewGrid data={q.data} />;
}
