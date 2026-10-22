import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import type { ConnectionDto } from "../../api/endpoints";
import { useEnv } from "../../context";
import { adminMessages as t } from "../../i18n/messages";
import { urls } from "../../lib/urls";

export function DangerTab({ connection }: { connection: ConnectionDto }) {
  const { api } = useEnv();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [typed, setTyped] = useState("");
  const leave = async () => {
    client.removeQueries({ queryKey: ["conn", connection.id] });
    await Promise.all([client.invalidateQueries({ queryKey: ["connections"] }), client.invalidateQueries({ queryKey: ["me"] })]);
    navigate(urls.adminConnections(), { replace: true });
  };
  const archive = useMutation({ mutationFn: () => api.archiveConnection(connection.id), onSuccess: leave });
  const remove = useMutation({ mutationFn: () => api.deleteConnection(connection.id), onSuccess: leave });
  const failed = archive.isError || remove.isError;
  return (
    <div>
      <section className="card">
        <h2>{t.archive}</h2>
        <p>{t.archiveBody}</p>
        {confirmArchive ? (
          <p className="form-actions">
            <button type="button" onClick={() => archive.mutate()} disabled={archive.isPending}>
              {t.archiveConfirm}
            </button>
            <button type="button" onClick={() => setConfirmArchive(false)}>
              {t.cancel}
            </button>
          </p>
        ) : (
          <button type="button" onClick={() => setConfirmArchive(true)}>
            {t.archive}
          </button>
        )}
      </section>
      <section className="card">
        <h2>{t.hardDelete}</h2>
        <p>{t.hardDeleteBody}</p>
        <p className="muted">{t.hardDeleteTyped(connection.name)}</p>
        <label>
          {t.hardDeleteConfirmLabel}
          <input value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
        </label>{" "}
        <button type="button" disabled={typed !== connection.name || remove.isPending} onClick={() => remove.mutate()}>
          {t.hardDelete}
        </button>
      </section>
      {failed ? (
        <p role="alert" className="state-error">
          {t.dangerFailed}
        </p>
      ) : null}
    </div>
  );
}
