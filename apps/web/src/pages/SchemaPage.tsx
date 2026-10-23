import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useEnv } from "../context";
import { RELATIONAL_KINDS } from "../lib/levels";
import { diagramKey, useCreateDiagram, useDiagrams, useUpdateDiagram } from "./erd/erdQueries";
import { useRouteIds } from "../routeIds";
import { groupByKind } from "../components/Tree";
import { ExportButton } from "../components/ExportDialog";
import { Loading, QueryError } from "../components/QueryError";
import { kindLabels, messages } from "../i18n/messages";
import { urls } from "../lib/urls";
import { useCollectionParam, useObjects, useRegisterTab, useSchemas } from "../queries";

export function SchemaPage() {
  const { cid = "", schema = "" } = useRouteIds();
  const col = useCollectionParam();
  const schemas = useSchemas(cid, col);
  const objects = useObjects(cid, schema, col);
  const name = schemas.data?.schemas.find((s) => s.id === schema)?.name ?? (schemas.isSuccess ? schema : undefined);
  useRegisterTab(name);
  const [pickedState, setPicked] = useState<{ scope: string; ids: string[] }>({ scope: "", ids: [] });
  // The selection belongs to one schema of one connection; navigating elsewhere starts empty.
  const scope = `${cid}/${schema}`;
  const picked = pickedState.scope === scope ? pickedState.ids : [];
  const togglePick = (id: string) => setPicked({ scope, ids: picked.includes(id) ? picked.filter((x) => x !== id) : [...picked, id] });

  const body = () => {
    if (objects.isPending) {
      return <Loading />;
    }
    if (objects.isError) {
      return <QueryError error={objects.error} notFound={messages.schemaNotInCollection} onRetry={() => void objects.refetch()} />;
    }
    const all = objects.data.pages.flatMap((p) => p.objects);
    if (all.length === 0) {
      return <p className="state muted">{messages.noObjects}</p>;
    }
    return (
      <>
        {groupByKind(all).map((group) => (
          <section key={group.kind}>
            <h3>{kindLabels[group.kind]}</h3>
            <span className="muted">{group.objects.length}</span>
            <ul className="plain">
              {group.objects.map((o) => (
                <li key={o.id}>
                  {RELATIONAL_KINDS.includes(o.kind) ? <input type="checkbox" aria-label={messages.erdSelect(o.name)} checked={picked.includes(o.id)} onChange={() => togglePick(o.id)} /> : null}{" "}
                  <Link to={urls.object(cid, o.id, col)}>{o.name}</Link>
                  {o.comment ? <span className="muted"> — {o.comment}</span> : null}
                </li>
              ))}
            </ul>
          </section>
        ))}
        {objects.hasNextPage ? (
          <button type="button" onClick={() => void objects.fetchNextPage()} disabled={objects.isFetchingNextPage}>
            {messages.loadMore}
          </button>
        ) : null}
      </>
    );
  };

  return (
    <section>
      <p className="crumbs">
        <Link to={urls.connection(cid, col)}>{messages.backToConnection}</Link>
      </p>
      <h1>{name ?? schema}</h1>
      <p>
        <ExportButton key={scope} cid={cid} col={col} schemaId={schema} objectIds={picked} />
      </p>
      {picked.length > 0 ? <PickBar cid={cid} schemaName={name ?? schema} picked={picked} onDone={() => setPicked({ scope, ids: [] })} /> : null}
      {body()}
    </section>
  );
}

/** Actions for the objects ticked on a schema screen: a new diagram, or add to one of the viewer's own. */
function PickBar({ cid, schemaName, picked, onDone }: { cid: string; schemaName: string; picked: string[]; onDone: () => void }) {
  const navigate = useNavigate();
  const { api } = useEnv();
  const client = useQueryClient();
  const own = useDiagrams(cid, "own");
  const create = useCreateDiagram(cid);
  const [target, setTarget] = useState("");
  const [error, setError] = useState(false);
  const update = useUpdateDiagram(cid, target);

  const createNew = () =>
    create.mutate(
      { name: messages.erdDefaultName(schemaName), objectIds: picked, expandDepth: 0, visibility: "private" },
      { onSuccess: (dto) => { onDone(); navigate(urls.diagram(cid, dto.id)); } },
    );
  const addToExisting = async () => {
    setError(false);
    try {
      // Fresh copy: the definition may have changed since the list was loaded.
      const current = await api.diagram(cid, target);
      client.setQueryData(diagramKey(cid, target), current);
      update.mutate((latest) => ({ objectIds: [...latest.objectIds, ...picked.filter((id) => !latest.objectIds.includes(id))] }), { onSuccess: () => { onDone(); navigate(urls.diagram(cid, target)); }, onError: () => setError(true) });
    } catch {
      setError(true);
    }
  };
  return (
    <div className="erd-pickbar" role="region" aria-label={messages.erdListTitle}>
      <span>{picked.length}</span>{" "}
      <button type="button" onClick={createNew} disabled={create.isPending}>
        {messages.erdNewDiagram}
      </button>{" "}
      <select aria-label={messages.erdTargetDiagram} value={target} onChange={(e) => setTarget(e.target.value)}>
        <option value="">{messages.erdPickDiagram}</option>
        {(own.data?.diagrams ?? []).map((d) => (
          <option key={d.id} value={d.id}>
            {d.name}
          </option>
        ))}
      </select>{" "}
      <button type="button" disabled={target === "" || update.isPending} onClick={() => void addToExisting()}>
        {messages.erdAddToDiagram}
      </button>
      {error || create.isError ? (
        <span role="alert" className="state-error">
          {" "}
          {messages.erdSaveFailed}
        </span>
      ) : null}
    </div>
  );
}
