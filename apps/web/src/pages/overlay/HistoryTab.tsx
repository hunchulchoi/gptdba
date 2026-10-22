import type { HistoryEntryDto } from "@gptdba/core";
import { Loading, QueryError } from "../../components/QueryError";
import { kindLabels, messages, usageLabels } from "../../i18n/messages";
import { RELATIONAL_KINDS } from "../../lib/levels";
import { useObjectHistory } from "../../overlayQueries";
import { useColumns } from "../../queries";

const fieldLabels: Record<string, string> = {
  comment: messages.teamComment,
  note: messages.note,
  tags: messages.tags,
  usageStatus: messages.usage,
  personalInfo: messages.personalInfo,
  encrypted: messages.encrypted,
  relationType: messages.relationTypeLabel,
  label: messages.relationLabel,
  sourceTableId: messages.relationSourceTable,
  targetTableId: messages.relationTargetTable,
  sourceColumnId: messages.relationSourceColumn,
  targetColumnId: messages.relationTargetColumn,
  objectKind: messages.historyObjectKind,
};
// Derived or internal fields: never a user-visible change.
const IGNORED = new Set(["id", "version", "createdAt", "updatedAt", "usageStatusSource", "objectId", "connectionId", "columns"]);

/** `table:sales` -> sales, `column:sales.store_id` -> store_id (ids only; free text is left alone). */
function shortName(v: string): string {
  const m = /^(table|view|column|procedure|function|package|trigger|sequence|schema):(.*)$/.exec(v);
  if (!m) return v;
  return m[1] === "column" ? m[2].slice(m[2].lastIndexOf(".") + 1) : m[2];
}

function show(key: string, v: unknown): string {
  if (v === undefined || v === null || v === "") return messages.none;
  if (Array.isArray(v)) return v.length === 0 ? messages.none : v.join(", ");
  if (typeof v === "boolean") return v ? messages.yes : messages.no;
  if (key === "usageStatus" && typeof v === "string") return usageLabels[v] ?? v;
  if (key === "objectKind" && typeof v === "string") return kindLabels[v] ?? v;
  if (/Ids?$/.test(key)) return Array.isArray(v) ? v.map((x) => shortName(String(x))).join(", ") : shortName(String(v));
  if (key === "relationType") return v === "virtual_fk" ? messages.relationVirtualFk : v === "semantic" ? messages.relationSemantic : String(v);
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/** "field: before → after" for every field that differs (create: only after; delete: only before). */
export function summarize(e: Pick<HistoryEntryDto, "before" | "after">): string[] {
  const keys = [...new Set([...Object.keys(e.before ?? {}), ...Object.keys(e.after ?? {})])].filter((k) => !IGNORED.has(k));
  return keys
    .map((k) => ({ k, from: show(k, e.before?.[k]), to: show(k, e.after?.[k]) }))
    // Compared as shown: absent vs empty ("없음 → 없음") is no change.
    .filter((x) => x.from !== x.to)
    .map((x) => `${fieldLabels[x.k] ?? x.k}: ${x.from} → ${x.to}`);
}

const actionLabel = { create: messages.historyCreate, update: messages.historyUpdate, delete: messages.historyDelete } as const;
const actorName = (a: HistoryEntryDto["actor"]) => a.displayName ?? (a.source === "user" ? messages.historyUnknownActor : messages.historySystem);

/** One newest-first list of the object, its column overlays and its relations (deleted ones included); entries say what they belong to. */
export function HistoryTab({ cid, oid, kind, col }: { cid: string; oid: string; kind: string; col: string | undefined }) {
  const columns = useColumns(cid, oid, col, RELATIONAL_KINDS.includes(kind));
  const history = useObjectHistory(cid, oid);
  const colNames = new Map((columns.data?.columns ?? []).map((c) => [c.id, c.name]));
  if (history.isPending) {
    return <Loading />;
  }
  if (history.isError) {
    return <QueryError error={history.error} onRetry={() => void history.refetch()} />;
  }
  const entries = history.data.pages.flatMap((p) => p.entries);
  const target = (e: HistoryEntryDto): string => {
    if (e.targetType === "column") {
      return messages.historyColumn(colNames.get(e.targetKey) ?? e.targetKey);
    }
    if (e.targetType === "relation") {
      const label = e.after?.label ?? e.before?.label;
      return messages.historyRelation(typeof label === "string" ? label : e.targetKey);
    }
    return messages.historyObject;
  };
  return (
    <div className="history">
      {entries.length === 0 ? <p className="state muted">{messages.historyEmpty}</p> : null}
      <ul className="plain" aria-label={messages.historyList}>
        {entries.map((e) => (
          <li key={e.id} className="history-entry">
            <div>
              <strong>{target(e)}</strong> <span className="badge">{actionLabel[e.action]}</span> {actorName(e.actor)}{" "}
              <time className="muted" dateTime={e.occurredAt}>
                {new Date(e.occurredAt).toLocaleString("ko-KR")}
              </time>
            </div>
            <ul>
              {summarize(e).map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
      {history.hasNextPage ? (
        <button type="button" onClick={() => void history.fetchNextPage()} disabled={history.isFetchingNextPage}>
          {messages.loadMore}
        </button>
      ) : null}
    </div>
  );
}
