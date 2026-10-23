import { useMutation } from "@tanstack/react-query";
import { Link, useParams, useSearchParams } from "react-router";
import type { ChangeKind } from "@gptdba/core";
import { ApiRequestError } from "../../api/http";
import { exportErrorText } from "../../components/ExportDialog";
import { Loading, QueryError, isStatus } from "../../components/QueryError";
import { useEnv } from "../../context";
import { compareMessages as t } from "../../i18n/messages";
import { urls } from "../../lib/urls";
import { UUID, useComparisonObject, useComparisonResult, useComparisons, useConnections, usePublishedCollections } from "../../queries";
import { ChangeDetail } from "../changes/ChangeDetail";
import { ChangeFilters, ChangeObjectList, Picker, collectionOptions } from "../changes/ChangeParts";

const norm = (raw: string | null) => (raw ? raw.toLowerCase() : undefined);

export function ComparePage() {
  const { id = "" } = useParams();
  const { exportComparison, saveBlob } = useEnv();
  const [params, setParams] = useSearchParams();
  const base = norm(params.get("base"));
  const target = norm(params.get("target"));
  const kind = params.get("kind") || undefined;
  const change = params.get("change") || undefined;
  const object = params.get("object") || undefined;
  const valid = (base === undefined || UUID.test(base)) && (target === undefined || UUID.test(target));

  const meta = useComparisons().data?.comparisons.find((c) => c.id === id);
  const connections = useConnections().data?.connections ?? [];
  const nameOf = (cid: string | undefined) => connections.find((c) => c.id === cid)?.name ?? t.unknownConnection;
  const result = useComparisonResult(id, { base, target, kind, change }, valid);
  const head = result.data?.pages[0];
  const baseCid = head?.base.connectionId ?? meta?.baseConnectionId ?? "";
  const targetCid = head?.target.connectionId ?? meta?.targetConnectionId ?? "";
  const basePublished = usePublishedCollections(baseCid);
  const targetPublished = usePublishedCollections(targetCid);

  const update = (patch: Record<string, string | undefined>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setParams(next);
  };
  const objects = result.data?.pages.flatMap((p) => p.objects) ?? [];
  const kinds = kind ? kind.split(",").filter(Boolean) : [];
  const toggleKind = (k: string) => update({ kind: (kinds.includes(k) ? kinds.filter((x) => x !== k) : [...kinds, k]).join(",") || undefined });

  const exporter = useMutation({
    mutationFn: (format: "xlsx" | "md") => exportComparison(id, { format, base: head?.base.collection.id, target: head?.target.collection.id, kind, change }),
    onSuccess: ({ blob, filename }) => saveBlob(blob, filename),
  });

  let body;
  if (!valid) {
    body = <p role="alert" className="state state-error">{t.invalidParam}</p>;
  } else if (result.isError) {
    body =
      result.error instanceof ApiRequestError && result.error.code === "ADAPTER_MISMATCH" ? (
        <p role="alert" className="state state-error">{t.adapterMismatch}</p>
      ) : (
        <QueryError error={result.error} onRetry={() => void result.refetch()} notFound={t.notFound} />
      );
  } else if (!head) {
    body = <Loading />;
  } else {
    const s = head.summary;
    body = (
      <>
        <ChangeFilters
          label={t.summaryLabel}
          summary={s}
          labels={t.labels}
          change={change}
          kinds={kinds}
          filtered={Boolean(change) || kinds.length > 0}
          unchangedText={t.same(s.unchanged)}
          onChange={(c: ChangeKind) => update({ change: change === c ? undefined : c, object: undefined })}
          onKind={toggleKind}
        />
        <p className="form-actions">
          {(["xlsx", "md"] as const).map((f) => (
            <button key={f} type="button" aria-label={f === "xlsx" ? t.exportExcel : t.exportMd} disabled={exporter.isPending} onClick={() => exporter.mutate(f)}>
              {exporter.isPending && exporter.variables === f ? t.exporting : f === "xlsx" ? "Excel" : "Markdown"}
            </button>
          ))}
        </p>
        {exporter.isError ? (
          <p role="alert" className="state-error">
            {exportErrorText(exporter.error)}
          </p>
        ) : null}
        <div className="chg-layout">
          <section aria-label={t.list} className="chg-list">
            {objects.length === 0 ? <p className="state muted">{t.noMatch}</p> : null}
            <ChangeObjectList objects={objects} labels={t.labels} selected={object} hrefFor={(oid) => urls.comparison(id, { base, target, kind, change, object: oid })} />
            {result.hasNextPage ? (
              <button type="button" onClick={() => void result.fetchNextPage()} disabled={result.isFetchingNextPage}>
                {t.more}
              </button>
            ) : null}
          </section>
          <section aria-label={t.detail} className="chg-panel">
            {object ? <ObjectDetail id={id} oid={object} base={head.base.collection.id} target={head.target.collection.id} /> : <p className="state muted">{t.selectObject}</p>}
          </section>
        </div>
      </>
    );
  }

  return (
    <section>
      <p className="crumbs">
        <Link to={urls.compare()}>←</Link>
      </p>
      <h1>{meta?.name ?? t.pageTitle}</h1>
      {meta ? (
        <p>
          <Link to={urls.compareEdit(id)}>{t.edit}</Link>
        </p>
      ) : null}
      <div role="group" aria-label={t.pickersLabel} className="chg-pickers">
        <span>
          {t.baseConn}: <strong>{nameOf(baseCid)}</strong>{" "}
          <Picker label={t.baseCollection} value={base ?? head?.base.collection.id} opts={collectionOptions(basePublished.data, head?.base.collection)} onChange={(v) => update({ base: v, target: target ?? head?.target.collection.id, object: undefined })} />
        </span>
        <span aria-hidden="true"> → </span>
        <span>
          {t.targetConn}: <strong>{nameOf(targetCid)}</strong>{" "}
          <Picker label={t.targetCollection} value={target ?? head?.target.collection.id} opts={collectionOptions(targetPublished.data, head?.target.collection)} onChange={(v) => update({ base: base ?? head?.base.collection.id, target: v, object: undefined })} />
        </span>
      </div>
      {body}
      <p className="muted chg-notes">{t.noteOverlay}</p>
    </section>
  );
}

function ObjectDetail({ id, oid, base, target }: { id: string; oid: string; base: string; target: string }) {
  const q = useComparisonObject(id, oid, { base, target });
  if (q.isPending) return <Loading />;
  if (q.isError) return isStatus(q.error, 404) ? <p className="state muted">{t.objectNoChange}</p> : <QueryError error={q.error} onRetry={() => void q.refetch()} />;
  return <ChangeDetail data={q.data} labels={t.labels} />;
}
