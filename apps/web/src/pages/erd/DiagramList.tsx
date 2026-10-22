import { useState } from "react";
import { Link, useNavigate } from "react-router";
import type { DiagramDto } from "@gptdba/core";
import { Loading, QueryError } from "../../components/QueryError";
import { messages } from "../../i18n/messages";
import { forgetErdState } from "../../lib/erdState";
import { urls } from "../../lib/urls";
import { useMe, useRegisterTab } from "../../queries";
import { useRouteIds } from "../../routeIds";
import { NameForm } from "./NameForm";
import { useCreateDiagram, useDeleteDiagram, useDiagrams, type DiagramScope } from "./erdQueries";

type Row = Omit<DiagramDto, "layout">;

export function DiagramList() {
  const { cid = "" } = useRouteIds();
  const navigate = useNavigate();
  const [scope, setScope] = useState<DiagramScope>("own");
  const [creating, setCreating] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const list = useDiagrams(cid, scope);
  const create = useCreateDiagram(cid);
  const remove = useDeleteDiagram(cid);
  useRegisterTab(messages.erdListTitle);
  const userId = useMe().data?.user.id;

  const open = (dto: DiagramDto) => navigate(urls.diagram(cid, dto.id));
  const duplicate = (d: Row) =>
    create.mutate(
      { name: messages.erdCopyName(d.name), objectIds: d.objectIds, includeDisconnected: d.includeDisconnected, expandDepth: d.expandDepth, expandDirection: d.expandDirection, maxNodes: d.maxNodes, edgeSources: d.edgeSources, visibility: "private" },
      { onSuccess: open },
    );

  return (
    <section>
      <p className="crumbs">
        <Link to={urls.connection(cid)}>{messages.backToConnection}</Link>
      </p>
      <h1>{messages.erdListTitle}</h1>
      <div className="erd-list-bar">
        <label>
          {messages.erdScope}{" "}
          <select aria-label={messages.erdScope} value={scope} onChange={(e) => setScope(e.target.value as DiagramScope)}>
            <option value="own">{messages.erdScopeOwn}</option>
            <option value="shared">{messages.erdScopeShared}</option>
          </select>
        </label>{" "}
        {creating ? (
          <NameForm initial="" submitLabel={messages.erdCreate} busy={create.isPending} onSubmit={(name) => create.mutate({ name, objectIds: [], visibility: "private" }, { onSuccess: open })} onCancel={() => setCreating(false)} />
        ) : (
          <button type="button" onClick={() => setCreating(true)}>
            {messages.erdNewDiagram}
          </button>
        )}
      </div>
      {create.isError ? (
        <p role="alert" className="state state-error">
          {messages.erdSaveFailed}
        </p>
      ) : null}
      {list.isPending ? <Loading /> : null}
      {list.isError ? <QueryError error={list.error} onRetry={() => void list.refetch()} /> : null}
      {list.isSuccess && list.data.diagrams.length === 0 ? <p className="state muted">{messages.erdListEmpty}</p> : null}
      {list.isSuccess && list.data.diagrams.length > 0 ? (
        <table className="grid">
          <thead>
            <tr>
              <th>{messages.colName}</th>
              <th>{messages.erdOwner}</th>
              <th>{messages.erdObjects}</th>
              <th>{messages.erdVisibility}</th>
              <th>{messages.erdUpdated}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {list.data.diagrams.map((d) => (
              <tr key={d.id}>
                <td>
                  <Link to={urls.diagram(cid, d.id)}>{d.name}</Link>
                </td>
                <td>{d.ownerName ?? ""}</td>
                <td>{d.objectIds.length}</td>
                <td>{d.visibility === "shared" ? messages.erdShared : messages.erdPrivate}</td>
                <td>{new Date(d.updatedAt).toLocaleString("ko-KR")}</td>
                <td>
                  <button type="button" aria-label={messages.erdDuplicateNamed(d.name)} disabled={create.isPending} onClick={() => duplicate(d)}>
                    {messages.erdDuplicate}
                  </button>{" "}
                  {d.isOwner ? (
                    confirming === d.id ? (
                      <>
                        <button type="button" aria-label={messages.erdDeleteConfirm} disabled={remove.isPending} onClick={() => remove.mutate(d.id, { onSuccess: () => userId && forgetErdState(userId, urls.diagram(cid, d.id)), onSettled: () => setConfirming(null) })}>
                          {messages.erdDeleteConfirm}
                        </button>{" "}
                        <button type="button" onClick={() => setConfirming(null)}>
                          {messages.cancel}
                        </button>
                      </>
                    ) : (
                      <button type="button" aria-label={messages.erdDeleteNamed(d.name)} onClick={() => setConfirming(d.id)}>
                        {messages.erdDelete}
                      </button>
                    )
                  ) : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {remove.isError ? (
        <p role="alert" className="state state-error">
          {messages.erdDeleteFailed}
        </p>
      ) : null}
    </section>
  );
}
