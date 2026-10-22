import { useState } from "react";
import { Link, useSearchParams } from "react-router";
import type { ColumnDto, ForeignKeyMetadata } from "@gptdba/core";
import { ApiRequestError } from "../api/http";
import { Loading, QueryError, isStatus } from "../components/QueryError";
import { kindLabels, messages, usageLabels } from "../i18n/messages";
import { RELATIONAL_KINDS, resolveTab, tabsFor, type ObjectTab } from "../lib/levels";
import { urls } from "../lib/urls";
import { useCollectionParam, useColumns, useDdl, useIndexes, useKeys, useObject, useRegisterTab } from "../queries";
import { useRouteIds } from "../routeIds";

const tabLabels: Record<ObjectTab, string> = {
  overview: messages.basicInfo,
  columns: messages.columns,
  keys: messages.keys,
  indexes: messages.indexes,
  ddl: messages.ddl,
};

/** "table:public.orders" -> "public.orders" */
const shortId = (id: string) => id.replace(/^[a-z]+:/, "");

export function ObjectPage() {
  const { cid = "", oid = "" } = useRouteIds();
  const col = useCollectionParam();
  const [params] = useSearchParams();
  const detail = useObject(cid, oid, col);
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
  const tab = resolveTab(object.kind, params.get("tab"));
  const tabHref = (t: ObjectTab) => {
    const next = new URLSearchParams(params);
    next.set("tab", t);
    return `?${next.toString()}`;
  };
  return (
    <section>
      <p className="crumbs">
        <Link to={urls.connection(cid, col)}>{messages.backToConnection}</Link>
      </p>
      <h1>{object.name}</h1>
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
      </nav>
      {tab === "overview" ? <Overview cid={cid} col={col} data={detail.data} /> : null}
      {tab === "columns" ? <ColumnsTab cid={cid} oid={oid} col={col} /> : null}
      {tab === "keys" ? <KeysTab cid={cid} oid={oid} col={col} /> : null}
      {tab === "indexes" ? <IndexesTab cid={cid} oid={oid} col={col} /> : null}
      {tab === "ddl" ? <DdlTab cid={cid} oid={oid} col={col} /> : null}
    </section>
  );
}

function Overview({ cid, col, data }: { cid: string; col: string | undefined; data: NonNullable<ReturnType<typeof useObject>["data"]> }) {
  const { object, overlay, effectiveComment } = data;
  const relational = RELATIONAL_KINDS.includes(object.kind);
  const none = <span className="muted">{messages.none}</span>;
  return (
    <dl className="props">
      <dt>{messages.kind}</dt>
      <dd>{kindLabels[object.kind] ?? object.kind}</dd>
      <dt>{messages.schema}</dt>
      <dd>
        <Link to={urls.schema(cid, object.schemaId, col)}>{object.schemaName}</Link>
      </dd>
      <dt>{messages.comment}</dt>
      <dd>{effectiveComment ?? none}</dd>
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
                {t}
              </li>
            ))}
          </ul>
        ) : (
          none
        )}
      </dd>
    </dl>
  );
}

function ColumnsTab({ cid, oid, col }: { cid: string; oid: string; col: string | undefined }) {
  const columns = useColumns(cid, oid, col, true);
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
        </tr>
      </thead>
      <tbody>
        {columns.data.columns.map((c) => (
          <tr key={c.id}>
            <td>{c.ordinal}</td>
            <td>{c.name}</td>
            <td>{c.dataType}</td>
            <td>{c.nullable ? messages.yes : messages.no}</td>
            <td>{c.defaultValue ?? ""}</td>
            <td>{c.effectiveComment ?? ""}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const nameMap = (columns: ColumnDto[] | undefined) => new Map((columns ?? []).map((c) => [c.id, c.name]));
const names = (ids: string[], map: Map<string, string>) => ids.map((id) => map.get(id) ?? id);

function KeysTab({ cid, oid, col }: { cid: string; oid: string; col: string | undefined }) {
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
