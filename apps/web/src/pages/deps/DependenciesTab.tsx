import { Link, useSearchParams } from "react-router";
import type { DependencyItemDto } from "@gptdba/core";
import { Loading, QueryError } from "../../components/QueryError";
import { dependencyMessages as t, kindLabels } from "../../i18n/messages";
import { urls } from "../../lib/urls";
import { useDependencies } from "../../queries";
import { EvidenceSection } from "./EvidenceSection";

const DEPTHS = [1, 2, 3] as const;

export function parseDepDepth(raw: string | null): 1 | 2 | 3 {
  return raw === "2" ? 2 : raw === "3" ? 3 : 1;
}

/** "What this object uses" and "what uses it" (GPTWEB-25), for every object kind. */
export function DependenciesTab({ cid, oid, kind, col }: { cid: string; oid: string; kind: string; col: string | undefined }) {
  const [params, setParams] = useSearchParams();
  const depth = parseDepDepth(params.get("depth"));
  const q = useDependencies(cid, oid, col, depth);
  const setDepth = (d: number) => {
    const next = new URLSearchParams(params);
    next.set("depth", String(d));
    setParams(next, { replace: true });
  };
  if (q.isPending) {
    return <Loading />;
  }
  if (q.isError) {
    return <QueryError error={q.error} onRetry={() => void q.refetch()} />;
  }
  const { support } = q.data;
  const names = new Map([...q.data.uses, ...q.data.usedBy].map((i) => [i.object.id, i.object.name]));
  const kindCollected = support.catalogKinds.includes(kind as never) || support.parsedKinds.includes(kind as never);
  const empty = (text: string) => <p className="state muted">{text}</p>;
  return (
    <div>
      {support.collected ? null : empty(t.notCollected)}
      <section aria-label={t.uses}>
        <h2>{t.uses}</h2>
        {!support.collected ? null : !kindCollected ? empty(t.unsupportedKind(kindLabels[kind] ?? kind)) : <DepList items={q.data.uses} cid={cid} col={col} names={names} />}
      </section>
      <section aria-label={t.usedBy}>
        <h2>{t.usedBy}</h2>
        <p className="chips" role="group" aria-label={t.depth}>
          {DEPTHS.map((d) => (
            <button key={d} type="button" aria-pressed={depth === d} className={depth === d ? "chip active" : "chip"} onClick={() => depth !== d && setDepth(d)}>
              {t.depthN(d)}
            </button>
          ))}
        </p>
        {support.collected ? <DepList items={q.data.usedBy} cid={cid} col={col} names={names} /> : null}
        {q.data.truncated ? <p className="state muted">{t.truncated}</p> : null}
      </section>
      <EvidenceSection cid={cid} oid={oid} col={col} />
    </div>
  );
}

function DepList({ items, cid, col, names }: { items: DependencyItemDto[]; cid: string; col: string | undefined; names: Map<string, string> }) {
  if (items.length === 0) {
    return <p className="state muted">{t.none}</p>;
  }
  return (
    <ul className="plain dep-list">
      {items.map((i) => (
        <li key={`${i.object.id}|${i.depth}`}>
          <span className="badge">{kindLabels[i.object.kind] ?? i.object.kind}</span>{" "}
          <Link to={urls.object(cid, i.object.id, col)}>{`${i.object.schemaName}.${i.object.name}`}</Link>
          {i.origin === "parsed" ? (
            <>
              {" "}
              <span className="badge badge-guess" title={t.parsedTitle}>
                {t.parsedBadge}
              </span>
            </>
          ) : null}
          {i.depth > 1 && i.viaObjectId ? <span className="muted"> {t.via(names.get(i.viaObjectId) ?? i.viaObjectId.replace(/^[a-z]+:[^.]*\./, ""))}</span> : null}
        </li>
      ))}
    </ul>
  );
}
