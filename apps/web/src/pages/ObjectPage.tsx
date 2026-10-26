import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { ColumnDto, ForeignKeyMetadata } from "@gptdba/core";
import { ApiRequestError } from "../api/http";
import { ObjectExportMenu } from "../components/ObjectExportMenu";
import { Loading, QueryError, isStatus } from "../components/QueryError";
import { changeMessages, dependencyMessages, kindLabels, messages, usageLabels } from "../i18n/messages";
import { RELATIONAL_KINDS, resolveTab, tabsFor, type ObjectTab } from "../lib/levels";
import { urls } from "../lib/urls";
import { useCanEdit, useFavorites, useToggleFavorite } from "../overlayQueries";
import { useObjectNaming } from "../namingQueries";
import { ColumnRow } from "./overlay/ColumnRow";
import { DependenciesTab } from "./deps/DependenciesTab";
import { ObjectChangesTab } from "./changes/ObjectChangesTab";
import { HistoryTab } from "./overlay/HistoryTab";
import { ObjectOverlayEditor } from "./overlay/ObjectOverlayEditor";
import { RelationsSection } from "./overlay/RelationsSection";
import { ClassificationCard } from "./classification/ClassificationCard";
import { PreviewTab } from "./sensitive/PreviewTab";
import { sensitiveMessages } from "../i18n/messages";
import { useCollectionParam, useLevel, useMe, useColumns, useDdl, useIndexes, useKeys, useObject, useRegisterTab } from "../queries";
import { useRouteIds } from "../routeIds";

const tabLabels: Record<ObjectTab, string> = {
  overview: messages.basicInfo,
  columns: messages.columns,
  keys: messages.keys,
  indexes: messages.indexes,
  ddl: messages.ddl,
  history: messages.historyTab,
  changes: changeMessages.objectTab,
  deps: dependencyMessages.tab,
};

/** "table:public.orders" -> "public.orders" */
const shortId = (id: string) => id.replace(/^[a-z]+:/, "");

export function ObjectPage() {
  const { cid = "", oid = "" } = useRouteIds();
  const col = useCollectionParam();
  const [params] = useSearchParams();
  const detail = useObject(cid, oid, col);
  const me = useMe();
  const levelOf = useLevel(cid);
  // Overlay writes target the latest collection; a past snapshot is read-only.
  const canEdit = useCanEdit(cid) && col === undefined;
  useRegisterTab(detail.data?.object.name);

  if (detail.isPending) {
    return <Loading />;
  }
  if (detail.isError) {
    return (
      <div>
        <QueryError error={detail.error} notFound={messages.objectNotInCollection} onRetry={() => void detail.refetch()} />
        {isStatus(detail.error, 404) ? <Link to={urls.connection(cid, col)}>{messages.backToConnection}</Link> : null}
      </div>
    );
  }
  const { object } = detail.data;
  // Row preview (needs the preview grant) is an extra tab on tables and views.
  const canPreview = me.data?.previewEnabled !== false && RELATIONAL_KINDS.includes(object.kind) && (levelOf === "admin" || (me.data?.connections.some((c) => c.connectionId.toLowerCase() === cid.toLowerCase() && c.canPreview) ?? false));
  const tab: ObjectTab | "preview" = params.get("tab") === "preview" && canPreview ? "preview" : resolveTab(object.kind, params.get("tab"));
  const tabHref = (t: ObjectTab | "preview") => {
    const next = new URLSearchParams(params);
    next.set("tab", t);
    return `?${next.toString()}`;
  };
  return (
    // Keyed: edit drafts and per-row editors belong to one (connection, object, collection) and never carry over.
    <section key={`${cid}|${oid}|${col ?? ""}`}>
      <p className="crumbs">
        <Link to={urls.connection(cid, col)}>{messages.backToConnection}</Link>
      </p>
      <div className="title-row">
        <h1>{object.name}</h1>
        <FavoriteStar cid={cid} oid={oid} />
        {object.kind === "table" || object.kind === "view" ? <ObjectExportMenu cid={cid} oid={oid} col={col} /> : null}
      </div>
      {RELATIONAL_KINDS.includes(object.kind) ? (
        <p>
          <Link to={urls.erd(cid, object.id, 1, col)}>{messages.erdOpenErd}</Link>
        </p>
      ) : null}
      <nav className="objtabs" aria-label={messages.objectTabs}>
        {tabsFor(object.kind).map((t) => (
          <Link key={t} to={tabHref(t)} className={t === tab ? "active" : undefined} aria-current={t === tab ? "page" : undefined}>
            {tabLabels[t]}
          </Link>
        ))}
        {canPreview ? (
          <Link to={tabHref("preview")} className={tab === "preview" ? "active" : undefined} aria-current={tab === "preview" ? "page" : undefined}>
            {sensitiveMessages.previewTab}
          </Link>
        ) : null}
      </nav>
      {tab === "overview" ? <Overview cid={cid} oid={oid} col={col} data={detail.data} canEdit={canEdit} /> : null}
      {tab === "columns" ? <ColumnsTab cid={cid} oid={oid} col={col} canEdit={canEdit} schemaName={object.schemaName} /> : null}
      {tab === "preview" ? <PreviewTab cid={cid} oid={oid} col={col} /> : null}
      {tab === "keys" ? <KeysTab cid={cid} oid={oid} col={col} canEdit={canEdit} openAdd={params.get("addRelation") === "1"} /> : null}
      {tab === "indexes" ? <IndexesTab cid={cid} oid={oid} col={col} /> : null}
      {tab === "ddl" ? <DdlTab cid={cid} oid={oid} col={col} /> : null}
      {tab === "history" ? <HistoryTab cid={cid} oid={oid} kind={object.kind} col={col} /> : null}
      {tab === "deps" ? <DependenciesTab cid={cid} oid={oid} kind={object.kind} col={col} /> : null}
      {tab === "changes" ? <ObjectChangesTab cid={cid} oid={oid} col={col} historyHref={tabHref("history")} /> : null}
    </section>
  );
}

function FavoriteStar({ cid, oid }: { cid: string; oid: string }) {
  const favorites = useFavorites(cid);
  const toggle = useToggleFavorite(cid);
  if (!favorites.isSuccess) {
    return null;
  }
  const on = favorites.data.objectIds.includes(oid);
  return (
    <>
      <button type="button" className="star" aria-pressed={on} aria-label={on ? messages.favoriteRemove : messages.favoriteAdd} disabled={toggle.isPending} onClick={() => toggle.mutate({ oid, on: !on })}>
        {on ? "★" : "☆"}
      </button>
      {toggle.isError ? (
        <span role="alert" className="state-error">
          {messages.favoriteFailed}
        </span>
      ) : null}
    </>
  );
}

function Overview({ cid, oid, col, data, canEdit }: { cid: string; oid: string; col: string | undefined; data: NonNullable<ReturnType<typeof useObject>["data"]>; canEdit: boolean }) {
  const { object, overlay, effectiveComment } = data;
  const relational = RELATIONAL_KINDS.includes(object.kind);
  const none = <span className="muted">{messages.none}</span>;
  const [editing, setEditing] = useState(false);
  return (
    <>
    <dl className="props">
      <dt>{messages.kind}</dt>
      <dd>{kindLabels[object.kind] ?? object.kind}</dd>
      <dt>{messages.schema}</dt>
      <dd>
        <Link to={urls.schema(cid, object.schemaId, col)}>{object.schemaName}</Link>
      </dd>
      <dt>{messages.comment}</dt>
      <dd>
        {effectiveComment ?? none}
        {overlay?.comment ? <span className="muted"> ({messages.teamCommentWins})</span> : null}
      </dd>
      <dt>{messages.collectedComment}</dt>
      <dd>{object.comment ?? none}</dd>
      <dt>{messages.teamComment}</dt>
      <dd>{overlay?.comment ?? none}</dd>
      <dt>{messages.note}</dt>
      <dd>{overlay?.note ?? none}</dd>
      {object.signature ? (
        <>
          <dt>{messages.signature}</dt>
          <dd>
            <code>{object.signature.join(", ")}</code>
          </dd>
        </>
      ) : null}
      {object.objectStatus ? (
        <>
          <dt>{messages.status}</dt>
          <dd>{object.objectStatus === "valid" ? messages.statusValid : messages.statusInvalid}</dd>
        </>
      ) : null}
      {object.kind === "trigger" && object.tableId ? (
        <>
          <dt>{messages.targetTable}</dt>
          <dd>
            <Link to={urls.object(cid, object.tableId, col)}>{shortId(object.tableId)}</Link>
          </dd>
        </>
      ) : null}
      {relational && object.rowCount !== undefined ? (
        <>
          <dt>{messages.rowCount}</dt>
          <dd>
            {messages.rowCountEstimate(object.rowCount.toLocaleString("en-US"))}
            {object.rowCountAnalyzedAt ? <span className="muted"> ({messages.rowCountAnalyzed(object.rowCountAnalyzedAt.slice(0, 10))})</span> : null}
          </dd>
        </>
      ) : null}
      <dt>{messages.usage}</dt>
      <dd>{overlay?.usageStatus ? (usageLabels[overlay.usageStatus] ?? overlay.usageStatus) : none}</dd>
      <dt>{messages.tags}</dt>
      <dd>
        {overlay && overlay.tags.length > 0 ? (
          <ul className="tags">
            {overlay.tags.map((t) => (
              <li key={t} className="badge">
                <Link to={urls.tag(cid, t)}>{t}</Link>
              </li>
            ))}
          </ul>
        ) : (
          none
        )}
      </dd>
    </dl>
    {canEdit && !editing ? (
      <p>
        <button type="button" onClick={() => setEditing(true)}>
          {messages.edit}
        </button>
      </p>
    ) : null}
    {canEdit && editing ? <ObjectOverlayEditor cid={cid} oid={oid} overlay={overlay} onDone={() => setEditing(false)} /> : null}
    {object.kind !== "sequence" ? <ClassificationCard cid={cid} oid={oid} col={col} canEdit={canEdit} teamComment={overlay?.comment ?? undefined} /> : null}
    </>
  );
}

function ColumnsTab({ cid, oid, col, canEdit, schemaName }: { cid: string; oid: string; col: string | undefined; canEdit: boolean; schemaName: string }) {
  const columns = useColumns(cid, oid, col, true);
  // GPTWEB-28: violations belong to the latest collection; a past snapshot shows none.
  const naming = useObjectNaming(cid, schemaName, oid, col === undefined);
  if (columns.isPending) {
    return <Loading />;
  }
  if (columns.isError) {
    return <QueryError error={columns.error} onRetry={() => void columns.refetch()} />;
  }
  if (columns.data.columns.length === 0) {
    return <p className="state muted">{messages.noColumns}</p>;
  }
  return (
    <table className="grid">
      <thead>
        <tr>
          <th>#</th>
          <th>{messages.colName}</th>
          <th>{messages.colType}</th>
          <th>{messages.colNullable}</th>
          <th>{messages.colDefault}</th>
          <th>{messages.colComment}</th>
          <th>{messages.colNote}</th>
          <th>{messages.colMarks}</th>
          {canEdit ? <th /> : null}
        </tr>
      </thead>
      <tbody>
        {columns.data.columns.map((c) => (
          <ColumnRow key={c.id} cid={cid} oid={oid} c={c} canEdit={canEdit} violations={naming.data?.get(c.id)?.map((v) => v.message)} />
        ))}
      </tbody>
    </table>
  );
}

const nameMap = (columns: ColumnDto[] | undefined) => new Map((columns ?? []).map((c) => [c.id, c.name]));
const names = (ids: string[], map: Map<string, string>) => ids.map((id) => map.get(id) ?? id);

function KeysTab({ cid, oid, col, canEdit, openAdd }: { cid: string; oid: string; col: string | undefined; canEdit: boolean; openAdd: boolean }) {
  const keys = useKeys(cid, oid, col, true);
  const columns = useColumns(cid, oid, col, true);
  if (keys.isPending) {
    return <Loading />;
  }
  if (keys.isError) {
    return <QueryError error={keys.error} onRetry={() => void keys.refetch()} />;
  }
  const local = nameMap(columns.data?.columns);
  const outgoing = keys.data.foreignKeys.filter((f) => f.sourceTableId === oid);
  const incoming = keys.data.foreignKeys.filter((f) => f.targetTableId === oid);
  return (
    <div>
      <section aria-label={messages.primaryKey}>
        <h2>{messages.primaryKey}</h2>
        {keys.data.primaryKeys.length === 0 ? (
          <p className="state muted">{messages.noPrimaryKey}</p>
        ) : (
          <ul>
            {keys.data.primaryKeys.map((pk) => (
              <li key={pk.id}>
                <strong>{pk.name}</strong> <span>{names(pk.columnIds, local).join(", ")}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
      <FkSection title={messages.fkOutgoing} fks={outgoing} direction="outgoing" cid={cid} col={col} local={local} />
      <FkSection title={messages.fkIncoming} fks={incoming} direction="incoming" cid={cid} col={col} local={local} />
      <RelationsSection cid={cid} oid={oid} col={col} canEdit={canEdit} openAdd={openAdd} />
    </div>
  );
}

function FkSection({ title, fks, direction, cid, col, local }: { title: string; fks: ForeignKeyMetadata[]; direction: "outgoing" | "incoming"; cid: string; col: string | undefined; local: Map<string, string> }) {
  return (
    <section aria-label={title}>
      <h2>{title}</h2>
      {fks.length === 0 ? (
        <p className="state muted">{messages.noForeignKeys}</p>
      ) : (
        <table className="grid">
          <thead>
            <tr>
              <th>{messages.keyName}</th>
              <th>{direction === "outgoing" ? messages.fkTarget : messages.fkSource}</th>
              <th>{messages.fkColumns}</th>
            </tr>
          </thead>
          <tbody>
            {fks.map((fk) => (
              <FkRow key={fk.id} fk={fk} direction={direction} cid={cid} col={col} local={local} />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function FkRow({ fk, direction, cid, col, local }: { fk: ForeignKeyMetadata; direction: "outgoing" | "incoming"; cid: string; col: string | undefined; local: Map<string, string> }) {
  const otherId = direction === "outgoing" ? fk.targetTableId : fk.sourceTableId;
  // A self-referencing key (same table both sides) maps entirely through the local columns.
  const sameTable = fk.sourceTableId === fk.targetTableId;
  const other = useColumns(cid, otherId, col, !sameTable);
  const otherNames = nameMap(other.data?.columns);
  const sourceNames = names(fk.sourceColumnIds, direction === "outgoing" || sameTable ? local : otherNames);
  const targetNames = names(fk.targetColumnIds, direction === "incoming" || sameTable ? local : otherNames);
  const mapping = fk.sourceColumnIds.map((_, i) => `${sourceNames[i]} → ${targetNames[i] ?? fk.targetColumnIds[i]}`);
  return (
    <tr>
      <td>{fk.name}</td>
      <td>
        <Link to={urls.object(cid, otherId, col)}>{shortId(otherId)}</Link>
      </td>
      <td>
        {mapping.map((m, i) => (
          <div key={i}>{m}</div>
        ))}
      </td>
    </tr>
  );
}

function IndexesTab({ cid, oid, col }: { cid: string; oid: string; col: string | undefined }) {
  const indexes = useIndexes(cid, oid, col, true);
  const columns = useColumns(cid, oid, col, true);
  if (indexes.isPending) {
    return <Loading />;
  }
  if (indexes.isError) {
    return <QueryError error={indexes.error} onRetry={() => void indexes.refetch()} />;
  }
  if (indexes.data.indexes.length === 0) {
    return <p className="state muted">{messages.noIndexes}</p>;
  }
  const local = nameMap(columns.data?.columns);
  return (
    <table className="grid">
      <thead>
        <tr>
          <th>{messages.idxName}</th>
          <th>{messages.idxUnique}</th>
          <th>{messages.idxColumns}</th>
        </tr>
      </thead>
      <tbody>
        {indexes.data.indexes.map((ix) => (
          <tr key={ix.id}>
            <td>{ix.name}</td>
            <td>{ix.unique ? messages.yes : messages.no}</td>
            <td>{names(ix.columnIds, local).join(", ")}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** App-level FORBIDDEN and source-level PERMISSION_DENIED are both 403 but mean different things. */
export function ddlErrorMessage(error: unknown): string {
  if (error instanceof ApiRequestError) {
    switch (error.code) {
      case "UNSUPPORTED_CAPABILITY":
        return messages.ddlUnsupported;
      case "PERMISSION_DENIED":
        return messages.ddlSourceDenied;
      case "FORBIDDEN":
        return messages.ddlAppForbidden;
      case "AUTHENTICATION_FAILED":
      case "CONNECTION_FAILED":
      case "TIMEOUT":
      case "BUSY":
        return messages.ddlSourceUnavailable;
      case "QUERY_FAILED":
        return messages.ddlQueryFailed;
      case "NOT_FOUND":
        return messages.objectNotInCollection;
    }
  }
  return messages.ddlGeneric;
}

function DdlTab({ cid, oid, col }: { cid: string; oid: string; col: string | undefined }) {
  const ddl = useDdl(cid, oid, col, true);
  const [copy, setCopy] = useState<"idle" | "ok" | "failed">("idle");
  if (ddl.isPending) {
    return <p className="state muted">{messages.ddlLoading}</p>;
  }
  if (ddl.isError) {
    if (ddl.error instanceof ApiRequestError && ddl.error.status === 401) {
      return null;
    }
    return (
      <div role="alert" className="state state-error">
        <p>{ddlErrorMessage(ddl.error)}</p>
        <button type="button" onClick={() => void ddl.refetch()}>
          {messages.retry}
        </button>
      </div>
    );
  }
  const text = ddl.data.ddl;
  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopy("ok");
    } catch {
      setCopy("failed");
    }
  };
  return (
    <div>
      <p>
        <button type="button" onClick={() => void onCopy()}>
          {messages.copy}
        </button>{" "}
        {copy === "ok" ? <span role="status">{messages.copied}</span> : null}
        {copy === "failed" ? <span role="status" className="state-error">{messages.copyFailed}</span> : null}
      </p>
      <pre className="ddl">{text}</pre>
    </div>
  );
}
