import { useState } from "react";
import { Link } from "react-router";
import type { ObjectSummaryDto } from "@gptdba/core";
import { messages, kindLabels } from "../i18n/messages";
import { KIND_ORDER } from "../lib/levels";
import { useRouteIds } from "../routeIds";
import { urls } from "../lib/urls";
import { useFavorites } from "../overlayQueries";
import { useCollectionRaw, useConnections, useObject, useObjects, useSchemas } from "../queries";
import { isStatus } from "./QueryError";

export function groupByKind(objects: ObjectSummaryDto[]): { kind: string; objects: ObjectSummaryDto[] }[] {
  return KIND_ORDER.map((kind) => ({ kind, objects: objects.filter((o) => o.kind === kind) })).filter((g) => g.objects.length > 0);
}

export function Tree() {
  const { cid } = useRouteIds();
  return (
    <nav className="tree" aria-label={messages.treeLabel}>
      {cid ? <ConnectionTree cid={cid} /> : <ConnectionLinks />}
    </nav>
  );
}

function ConnectionLinks() {
  const connections = useConnections().data?.connections ?? [];
  return (
    <div>
      <p className="muted tree-hint">{messages.treeNoConnection}</p>
      <ul>
        {connections.map((c) => (
          <li key={c.id}>
            <Link to={urls.connection(c.id)}>{c.name}</Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

interface Override {
  open: boolean;
  /** The navigation (target) the override was made on; ancestry of the current target ignores older ones. */
  nav: string;
}
type Overrides = Record<string, Override>;

function ConnectionTree({ cid }: { cid: string }) {
  const { id: col, raw, valid } = useCollectionRaw();
  const { schema: currentSchema, oid } = useRouteIds();
  const schemas = useSchemas(cid, col, valid);
  const current = useObject(cid, oid, col, valid).data?.object;
  const [toggled, setToggled] = useState<Overrides>({});
  const [favOnly, setFavOnly] = useState(false);
  const favorites = useFavorites(cid).data?.objectIds;
  const activeSchemaId = currentSchema ?? current?.schemaId;
  // Expansion state is per (connection, collection); a manual change to the current ancestry only holds for that navigation.
  const scope = `${cid}|${col ?? ""}|`;
  const nav = `${scope}${currentSchema ?? ""}|${oid ?? ""}`;
  const isOpen = (key: string, auto: boolean) => {
    const o = toggled[scope + key];
    if (!o || (auto && o.nav !== nav)) {
      return auto;
    }
    return o.open;
  };
  const toggle = (key: string, auto: boolean) => setToggled((prev) => ({ ...prev, [scope + key]: { open: !isOpen(key, auto), nav } }));

  if (raw && !valid) {
    return null;
  }
  if (schemas.isPending) {
    return <p className="muted tree-hint">{messages.loading}</p>;
  }
  if (schemas.isError) {
    return isStatus(schemas.error, 404) || isStatus(schemas.error, 401) ? null : <p className="muted tree-hint">{messages.loadFailed}</p>;
  }

  const filter = (
    <label className="tree-fav">
      <input type="checkbox" checked={favOnly} onChange={(e) => setFavOnly(e.target.checked)} /> {messages.favoritesOnly}
    </label>
  );
  if (favOnly) {
    return (
      <div>
        {filter}
        {(favorites ?? []).length === 0 ? (
          <p className="muted tree-hint">{messages.noFavorites}</p>
        ) : (
          <ul>
            {(favorites ?? []).map((id) => (
              <li key={id}>
                <Link to={urls.object(cid, id, col)} aria-current={id === oid ? "page" : undefined} className={id === oid ? "current" : undefined}>
                  {id.replace(/^[a-z]+:/, "")}
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>
    );
  }
  return (
    <div>
    {filter}
    <ul>
      {schemas.data.schemas.map((s) => {
        const key = `s:${s.id}`;
        const auto = s.id === activeSchemaId;
        const open = isOpen(key, auto);
        return (
          <li key={s.id}>
            <div className="tree-row">
              <button type="button" className="tree-toggle" aria-expanded={open} aria-label={`${s.name} ${open ? messages.collapse : messages.expand}`} onClick={() => toggle(key, auto)}>
                {open ? "▾" : "▸"}
              </button>
              <Link to={urls.schema(cid, s.id, col)} aria-current={currentSchema === s.id ? "page" : auto ? "true" : undefined} className={auto ? "current" : undefined}>
                {s.name}
              </Link>
            </div>
            {open ? <SchemaNode cid={cid} schemaId={s.id} col={col} currentOid={oid} current={current?.schemaId === s.id ? current : undefined} isOpen={isOpen} toggle={toggle} /> : null}
          </li>
        );
      })}
    </ul>
    </div>
  );
}

interface SchemaNodeProps {
  cid: string;
  schemaId: string;
  col: string | undefined;
  currentOid: string | undefined;
  /** The current object when it belongs to this schema; it may be missing from the fetched pages. */
  current: ObjectSummaryDto | undefined;
  isOpen: (key: string, auto: boolean) => boolean;
  toggle: (key: string, auto: boolean) => void;
}

function SchemaNode({ cid, schemaId, col, currentOid, current, isOpen, toggle }: SchemaNodeProps) {
  const objects = useObjects(cid, schemaId, col);
  if (objects.isPending) {
    return <p className="muted tree-hint">{messages.loading}</p>;
  }
  if (objects.isError) {
    return <p className="muted tree-hint">{messages.loadFailed}</p>;
  }
  const all = objects.data.pages.flatMap((p) => p.objects);
  if (current && !all.some((o) => o.id === current.id)) {
    all.push(current);
  }
  if (all.length === 0) {
    return <p className="muted tree-hint">{messages.noObjects}</p>;
  }
  return (
    <ul className="tree-kinds">
      {groupByKind(all).map((group) => {
        const key = `k:${schemaId}:${group.kind}`;
        const auto = group.kind === current?.kind;
        const open = isOpen(key, auto);
        return (
          <li key={group.kind}>
            <div className="tree-row">
              <button type="button" className="tree-toggle" aria-expanded={open} aria-label={`${kindLabels[group.kind]} ${open ? messages.collapse : messages.expand}`} onClick={() => toggle(key, auto)}>
                {open ? "▾" : "▸"}
              </button>
              <span>
                {kindLabels[group.kind]} <span className="muted">{group.objects.length}</span>
              </span>
            </div>
            {open ? (
              <ul>
                {group.objects.map((o) => (
                  <li key={o.id}>
                    <Link to={urls.object(cid, o.id, col)} aria-current={o.id === currentOid ? "page" : undefined} className={o.id === currentOid ? "current" : undefined}>
                      {o.name}
                    </Link>
                  </li>
                ))}
              </ul>
            ) : null}
          </li>
        );
      })}
      {objects.hasNextPage ? (
        <li>
          <button type="button" onClick={() => void objects.fetchNextPage()} disabled={objects.isFetchingNextPage}>
            {messages.loadMore}
          </button>
        </li>
      ) : null}
    </ul>
  );
}
