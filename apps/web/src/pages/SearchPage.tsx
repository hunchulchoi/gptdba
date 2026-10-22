import { Link, useSearchParams } from "react-router";
import { Loading, QueryError, isStatus } from "../components/QueryError";
import { kindLabels, messages, reasonLabels } from "../i18n/messages";
import { KIND_ORDER } from "../lib/levels";
import { urls } from "../lib/urls";
import { ApiRequestError } from "../api/http";
import { useCollectionParam, useRegisterTab, useSearch } from "../queries";
import { useRouteIds } from "../routeIds";

export const MIN_QUERY = 2;

export function SearchPage() {
  const { cid = "" } = useRouteIds();
  const [params, setParams] = useSearchParams();
  const q = (params.get("q") ?? "").trim();
  const selected = (params.get("kind") ?? "")
    .split(",")
    .filter((k, i, all) => (KIND_ORDER as readonly string[]).includes(k) && all.indexOf(k) === i);
  const kind = selected.length > 0 ? selected.join(",") : undefined;
  const pastCollection = useCollectionParam() !== undefined;
  const ready = q.length >= MIN_QUERY;
  const search = useSearch(cid, q, kind, ready);
  useRegisterTab(q ? messages.searchTitle(q) : undefined);

  const toggle = (k: string) => {
    const next = new URLSearchParams(params);
    const kinds = selected.includes(k) ? selected.filter((x) => x !== k) : [...selected, k];
    if (kinds.length > 0) {
      next.set("kind", kinds.join(","));
    } else {
      next.delete("kind");
    }
    setParams(next);
  };

  const hits = search.data?.pages.flatMap((p) => p.hits) ?? [];
  const first = search.data?.pages[0];
  const indexing = first !== undefined && first.indexedCollectionId !== first.collectionId;

  return (
    <section>
      <h1>{q ? messages.searchHeading(q) : messages.searchLabel}</h1>
      {pastCollection ? (
        <p className="state muted" role="status">
          {messages.searchLatestOnly}
        </p>
      ) : null}
      <div className="chips" role="group" aria-label={messages.searchKinds}>
        {KIND_ORDER.map((k) => (
          <button key={k} type="button" className={selected.includes(k) ? "chip active" : "chip"} aria-pressed={selected.includes(k)} onClick={() => toggle(k)}>
            {kindLabels[k]}
          </button>
        ))}
      </div>
      {q === "" ? <p className="state muted">{messages.searchPrompt}</p> : null}
      {q !== "" && !ready ? <p className="state muted">{messages.searchTooShort}</p> : null}
      {ready && search.isPending ? <Loading /> : null}
      {ready && search.isError ? (
        search.error instanceof ApiRequestError && search.error.status === 422 ? (
          <p role="alert" className="state state-error">
            {messages.searchInvalid}
          </p>
        ) : (
          <QueryError error={search.error} notFound={messages.noPublishedCollection} onRetry={() => void search.refetch()} />
        )
      ) : null}
      {ready && search.isError && isStatus(search.error, 404) ? <Link to={urls.connection(cid)}>{messages.backToConnection}</Link> : null}
      {indexing ? (
        <p className="state muted" role="status">
          {messages.searchIndexing}
        </p>
      ) : null}
      {search.isSuccess && hits.length === 0 && !indexing ? <p className="state muted">{messages.searchEmpty}</p> : null}
      {hits.length > 0 ? (
        <ul className="results" aria-label={messages.searchResults}>
          {hits.map((h) => (
            <li key={h.object.id} className="result">
              <div>
                <Link to={urls.object(cid, h.object.id)}>{h.object.name}</Link>{" "}
                <span className="badge">{kindLabels[h.object.kind] ?? h.object.kind}</span> <span className="muted">{h.object.schemaName}</span>
              </div>
              {h.object.comment ? <div className="muted">{h.object.comment}</div> : null}
              <ul className="reasons" aria-label={messages.searchReasonLabel}>
                {h.reasons.map((r, i) => (
                  <li key={i}>
                    <span className={`badge badge-${r.mode}`}>{reasonLabels[r.mode] ?? r.mode}</span> <span className="muted">{r.detail}</span>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      ) : null}
      {search.hasNextPage ? (
        <button type="button" onClick={() => void search.fetchNextPage()} disabled={search.isFetchingNextPage}>
          {messages.loadMore}
        </button>
      ) : null}
    </section>
  );
}
