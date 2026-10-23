import { ConfirmedBadge } from "./sensitive/sensitiveParts";
import { Link, useSearchParams } from "react-router";
import { Loading, QueryError, isStatus } from "../components/QueryError";
import { kindLabels, messages, namingMessages, reasonLabels, semanticMessages as sm } from "../i18n/messages";
import { KIND_ORDER, levelAtLeast } from "../lib/levels";
import { urls } from "../lib/urls";
import { ApiRequestError } from "../api/http";
import { useCollectionParam, useLevel, useRegisterTab, useSearch, useSemanticAvailability } from "../queries";
import { useRouteIds } from "../routeIds";

export const MIN_QUERY = 2;

const PREF_KEY = "gptdba.semantic.pref";

function readStore(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStore(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // remembering is a convenience only
  }
}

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
  // Semantic part is on unless the URL says semantic=0 (or, without a URL value, the remembered preference is off).
  const urlSemantic = params.get("semantic");
  const semanticOff = urlSemantic === "0" || (urlSemantic !== "1" && readStore(PREF_KEY) === "0");
  const search = useSearch(cid, q, kind, ready, semanticOff);
  const semanticStatus = useSemanticAvailability(cid);
  const isAdmin = levelAtLeast(useLevel(cid), "admin");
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
  const serverSemantic = first?.semantic;
  // Visibility comes from the connection's own status, independent of the mode of this search request.
  const showSwitch = semanticStatus.data?.available === true && semanticStatus.data.enabled;
  const setSemantic = (on: boolean) => {
    writeStore(PREF_KEY, on ? "1" : "0");
    // Pin the current state into the entry being left, so back restores it even though the remembered default changed.
    if (urlSemantic === null) {
      const here = new URLSearchParams(params);
      here.set("semantic", semanticOff ? "0" : "1");
      setParams(here, { replace: true });
    }
    const next = new URLSearchParams(params);
    next.set("semantic", on ? "1" : "0");
    setParams(next);
  };
  const semantic = semanticOff ? undefined : serverSemantic;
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
      {showSwitch ? (
        <label className="semantic-switch">
          <input type="checkbox" role="switch" aria-checked={!semanticOff} checked={!semanticOff} onChange={(e) => setSemantic(e.target.checked)} /> {sm.searchSwitch}
        </label>
      ) : null}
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
      {first?.expandedFrom && first.expandedFrom.physical.length > 0 ? (
        <p className="state muted" role="status">
          {namingMessages.searchExpanded(first.expandedFrom.query, first.expandedFrom.physical)}
        </p>
      ) : null}
      {semantic === "partial" ? (
        <p className="state muted" role="status">
          {sm.searchPartial}
        </p>
      ) : null}
      {semantic === "failed" ? (
        <p className="state muted" role="status">
          {sm.searchFailed}
        </p>
      ) : null}
      {semantic === "off" && isAdmin ? (
        <p className="state muted">
          <Link to={urls.settings(cid, "semantic")}>{sm.searchEnableLink}</Link>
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
              {h.sensitiveColumns && h.sensitiveColumns.length > 0 ? (
                <div>
                  {h.sensitiveColumns.map((c) => (
                    <span key={c.columnId}>
                      <span className="muted">{c.name}</span> <ConfirmedBadge category={c.category} />{" "}
                    </span>
                  ))}
                </div>
              ) : null}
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
