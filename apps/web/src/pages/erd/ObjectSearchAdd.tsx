import { useState } from "react";
import { kindLabels, messages } from "../../i18n/messages";
import { useSearch } from "../../queries";

/** Finds tables/views with the regular search API and hands the picked one to `onAdd`. */
export function ObjectSearchAdd({ cid, onAdd, inDiagram }: { cid: string; onAdd: (id: string) => void; inDiagram: readonly string[] }) {
  const [text, setText] = useState("");
  const q = text.trim();
  const search = useSearch(cid, q, "table,view", q.length >= 2);
  const hits = q.length >= 2 ? (search.data?.pages.flatMap((p) => p.hits) ?? []).filter((h) => h.object.kind === "table" || h.object.kind === "view") : [];
  return (
    <div className="erd-add">
      <input type="search" role="searchbox" aria-label={messages.erdAddObject} placeholder={messages.erdAddObjectPlaceholder} maxLength={200} value={text} onChange={(e) => setText(e.target.value)} />
      {hits.length > 0 ? (
        <ul className="erd-add-results plain">
          {hits.slice(0, 10).map((h) => (
            <li key={h.object.id}>
              <button type="button" aria-label={messages.erdAddNamed(h.object.name)} disabled={inDiagram.includes(h.object.id)} onClick={() => onAdd(h.object.id)}>
                {h.object.name}
              </button>{" "}
              <span className="badge">{kindLabels[h.object.kind] ?? h.object.kind}</span> <span className="muted">{h.object.schemaName}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
