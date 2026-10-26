import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { useRouteIds } from "../routeIds";
import type { CollectionSummaryDto } from "@gptdba/core";
import { ApiRequestError } from "../api/http";
import { ExportButton } from "../components/ExportDialog";
import { Loading, QueryError, isStatus } from "../components/QueryError";
import { useEnv } from "../context";
import { adminMessages, messages, phaseLabels } from "../i18n/messages";
import { urls } from "../lib/urls";
import { useFavorites, useTags } from "../overlayQueries";
import { ChangesCard } from "./changes/ChangesCard";
import { levelAtLeast } from "../lib/levels";
import { isActiveRun, useCanCollect, useLevel, useCollectionParam, useConnection, useLatestCollection, useMarkStarted, useRegisterTab, useSchemas } from "../queries";
import { AdapterIcon } from "../components/AdapterIcon";

function startErrorText(error: unknown): string {
  if (error instanceof ApiRequestError) {
    if (error.status === 403) return messages.forbidden;
    if (error.status === 409 || error.code === "COLLECTION_IN_PROGRESS") return messages.collectionInProgress;
    if (error.status === 429 || error.code === "QUEUE_FULL") return messages.queueFull;
    if (error.status === 503) return messages.serviceUnavailable;
    if (error.status === 404) return messages.notFoundOrNoAccess;
  }
  return messages.startFailed;
}

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString("ko-KR") : "");

export function ConnectionOverview() {
  const { cid = "" } = useRouteIds();
  const col = useCollectionParam();
  const connection = useConnection(cid).data;
  useRegisterTab(connection?.name);
  const canSettings = levelAtLeast(useLevel(cid), "edit");
  if (!connection) {
    return null;
  }
  return (
    <section>
      <h1>{connection.name}</h1>
      {canSettings ? (
        <p>
          <Link to={urls.settings(cid)}>{adminMessages.settingsLink}</Link>
        </p>
      ) : null}
      <h2>{messages.connectionInfo}</h2>
      <dl className="props">
        <dt>{messages.adapter}</dt>
        <dd>
          <AdapterIcon adapterId={connection.adapterId} /> {connection.adapterId}
        </dd>
        <dt>{messages.host}</dt>
        <dd>
          {connection.host}:{connection.port}
        </dd>
        <dt>{messages.database}</dt>
        <dd>{connection.databaseName}</dd>
        <dt>{messages.username}</dt>
        <dd>{connection.username}</dd>
      </dl>
      <p>
        <ExportButton key={cid} cid={cid} col={col} />
      </p>
      <CollectionPanel key={cid} cid={cid} />
      <ChangesCard key={`changes-${cid}`} cid={cid} />
      <FavoritesList cid={cid} col={col} />
      <TagList cid={cid} />
      <SchemaList cid={cid} col={col} />
    </section>
  );
}

function CollectionPanel({ cid }: { cid: string }) {
  const { api } = useEnv();
  const client = useQueryClient();
  const latestQuery = useLatestCollection(cid);
  const canCollect = useCanCollect(cid);
  const markStarted = useMarkStarted();
  // The originating connection travels as the variable: a response arriving after a connection switch must not touch the new one.
  const start = useMutation({
    mutationFn: (target: string) => api.startCollection(target),
    onSuccess: (started, target) => markStarted(target, started.collectionId),
    onError: (error) => {
      if (error instanceof ApiRequestError && error.status === 403) {
        void client.invalidateQueries({ queryKey: ["me"] });
      }
    },
    onSettled: (_data, _error, target) => client.invalidateQueries({ queryKey: ["conn", target, "collections"] }),
  });
  const latest: CollectionSummaryDto | undefined = latestQuery.data?.collections[0];
  const active = isActiveRun(latest);
  return (
    <>
      <h2>{messages.collectionStatus}</h2>
      <div data-testid="collection-status" className="card status">
        {latestQuery.isPending ? <Loading /> : null}
        {latestQuery.isError ? <QueryError error={latestQuery.error} onRetry={() => void latestQuery.refetch()} /> : null}
        {latestQuery.isSuccess && !latest ? <p>{messages.neverCollected}</p> : null}
        {latest && active ? (
          <p>
            {messages.collectingNow} · {messages.phaseLabel}: {phaseLabels[latest.phase] ?? latest.phase}
          </p>
        ) : null}
        {latest?.status === "failed" ? (
          <>
            <p className="state-error">
              {messages.collectionFailed}: {latest.errorMessage ?? latest.errorCode ?? ""}
            </p>
            <p className="muted">{when(latest.finishedAt ?? latest.createdAt)}</p>
          </>
        ) : null}
        {latest?.status === "succeeded" ? (
          <>
            <p>
              {messages.collectionSucceeded} · {when(latest.publishedAt ?? latest.finishedAt)}
            </p>
            {latest.counts ? (
              <p className="muted">
                {messages.countObjects(latest.counts.objects)} · {messages.countColumns(latest.counts.columns)} · {messages.countForeignKeys(latest.counts.foreignKeys)}
              </p>
            ) : null}
          </>
        ) : null}
        {canCollect && latestQuery.isSuccess && !active ? (
          <button type="button" onClick={() => start.mutate(cid)} disabled={start.isPending}>
            {messages.startCollection}
          </button>
        ) : null}
        {start.isError && !isStatus(start.error, 401) ? <p role="alert" className="state-error">{startErrorText(start.error)}</p> : null}
      </div>
    </>
  );
}

function SchemaList({ cid, col }: { cid: string; col: string | undefined }) {
  const schemas = useSchemas(cid, col);
  const latest = useLatestCollection(cid).data?.collections[0];
  return (
    <>
      <h2>{messages.schemas}</h2>
      {schemas.isPending ? <Loading /> : null}
      {schemas.isError ? (
        isStatus(schemas.error, 404) ? (
          // Without any run the status panel already says "not collected yet".
          latest || col ? <p className="state muted">{col ? messages.collectionNotFound : messages.noPublishedCollection}</p> : null
        ) : (
          <QueryError error={schemas.error} onRetry={() => void schemas.refetch()} />
        )
      ) : null}
      {schemas.isSuccess && schemas.data.schemas.length === 0 ? <p className="state muted">{messages.noSchemas}</p> : null}
      {schemas.isSuccess && schemas.data.schemas.length > 0 ? (
        <ul className="plain">
          {schemas.data.schemas.map((s) => (
            <li key={s.id}>
              <Link to={urls.schema(cid, s.id, col)}>{s.name}</Link>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

const shortId = (id: string) => id.replace(/^[a-z]+:/, "");

/** Personal favorites; silent while loading or when the list cannot be read (it is a convenience). */
function FavoritesList({ cid, col }: { cid: string; col: string | undefined }) {
  const favorites = useFavorites(cid);
  if (!favorites.isSuccess) {
    return null;
  }
  return (
    <section aria-label={messages.favorites}>
      <h2>{messages.favorites}</h2>
      {favorites.data.objectIds.length === 0 ? (
        <p className="state muted">{messages.noFavorites}</p>
      ) : (
        <ul className="plain">
          {favorites.data.objectIds.map((id) => (
            <li key={id}>
              <Link to={urls.object(cid, id, col)}>{shortId(id)}</Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TagList({ cid }: { cid: string }) {
  const tags = useTags(cid);
  if (!tags.isSuccess || tags.data.tags.length === 0) {
    return null;
  }
  return (
    <section aria-label={messages.tagList}>
      <h2>{messages.tagList}</h2>
      <ul className="tags">
        {tags.data.tags.map((t) => (
          <li key={t.tag} className="badge">
            <Link to={urls.tag(cid, t.tag)}>{t.tag}</Link> <span className="muted">{t.count}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
