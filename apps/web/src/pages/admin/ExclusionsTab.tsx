import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { ExclusionRulesResponse } from "@gptdba/core";
import { Loading, QueryError } from "../../components/QueryError";
import { useEnv } from "../../context";
import { adminMessages as t } from "../../i18n/messages";
import { useExclusions } from "../../adminQueries";
import { reasonOf } from "./errors";

const lines = (text: string) => text.split("\n").map((l) => l.trim()).filter((l) => l !== "");

export function ExclusionsTab({ cid }: { cid: string }) {
  const query = useExclusions(cid);
  if (query.isPending) return <Loading />;
  if (query.isError) return <QueryError error={query.error} onRetry={() => void query.refetch()} />;
  return <Editor cid={cid} data={query.data} />;
}

function Editor({ cid, data }: { cid: string; data: ExclusionRulesResponse }) {
  const { api } = useEnv();
  const client = useQueryClient();
  const [tableIds, setTableIds] = useState(data.tableIds.join("\n"));
  const [patterns, setPatterns] = useState(data.patterns.join("\n"));
  const save = useMutation({
    mutationFn: () => api.putExclusions(cid, { tableIds: lines(tableIds), patterns: lines(patterns) }),
    onSuccess: async () => {
      // Exclusions live in the connection options, so the cached connection is stale too.
      await Promise.all([client.invalidateQueries({ queryKey: ["conn", cid, "exclusions"] }), client.invalidateQueries({ queryKey: ["conn", cid, "info"] })]);
    },
  });
  const reason = reasonOf(save.error);
  return (
    <form
      className="adminform"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate();
      }}
    >
      <p className="muted">{t.exclusionHint}</p>
      <label>
        {t.exclusionTables}
        <textarea rows={6} value={tableIds} onChange={(e) => setTableIds(e.target.value)} />
      </label>
      <label>
        {t.exclusionPatterns}
        <textarea rows={6} value={patterns} onChange={(e) => setPatterns(e.target.value)} />
      </label>
      <p className="form-actions">
        <button type="submit" disabled={save.isPending}>
          {t.save}
        </button>
      </p>
      {save.isError ? (
        <p role="alert" className="state-error">
          {t.saveFailed}
          {reason ? `: ${reason}` : ""}
        </p>
      ) : null}
      {save.isSuccess ? <p role="status">{t.saved}</p> : null}
    </form>
  );
}
