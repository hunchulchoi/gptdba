import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { PasskeyDto } from "@gptdba/core";
import { useState } from "react";
import { ApiRequestError } from "../api/http";
import { useMyPasskeys } from "../adminQueries";
import { Loading, QueryError } from "../components/QueryError";
import { useEnv } from "../context";
import { passkeyMessages as t } from "../i18n/messages";
import { registerOutcome, registerPasskey } from "./passkeyRegister";

const day = (iso: string) => new Date(iso).toLocaleDateString("ko-KR");

function writeError(e: unknown, fallback: string): string {
  if (e instanceof ApiRequestError) {
    if (e.code === "LAST_PASSKEY") return t.last;
    if (e.code === "PASSKEY_LIMIT") return t.limit;
    return `${fallback}: ${e.message}`;
  }
  return fallback;
}

/** Account page section: list, rename, add, delete (the last one cannot be deleted). */
export function Passkeys() {
  const { api, webauthn } = useEnv();
  const qc = useQueryClient();
  const list = useMyPasskeys();
  const refresh = () => qc.invalidateQueries({ queryKey: ["me", "passkeys"] });
  const [renaming, setRenaming] = useState<{ id: string; name: string } | undefined>();
  const [removing, setRemoving] = useState<PasskeyDto | undefined>();
  const add = useMutation({ gcTime: 0, mutationFn: () => registerPasskey(api, webauthn), onSuccess: refresh });
  const rename = useMutation({
    gcTime: 0,
    mutationFn: (v: { id: string; name: string }) => api.renamePasskey(v.id, v.name.trim()),
    onSuccess: async () => {
      setRenaming(undefined);
      await refresh();
    },
  });
  const remove = useMutation({
    gcTime: 0,
    mutationFn: (id: string) => api.deletePasskey(id),
    onSuccess: async () => {
      setRemoving(undefined);
      await refresh();
    },
    onError: () => setRemoving(undefined),
  });
  const addOutcome = add.isError ? registerOutcome(add.error) : undefined;
  const passkeys = list.data?.passkeys ?? [];
  const only = passkeys.length <= 1;

  return (
    <section>
      <h2>{t.title}</h2>
      <p>{t.intro}</p>
      {list.isPending ? <Loading /> : list.isError ? <QueryError error={list.error} onRetry={() => void list.refetch()} /> : passkeys.length === 0 ? (
        <p className="muted">{t.none}</p>
      ) : (
        <table className="grid">
          <thead>
            <tr>
              <th>{t.name}</th>
              <th>{t.kind}</th>
              <th>{t.created}</th>
              <th>{t.lastUsed}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {passkeys.map((p) => (
              <tr key={p.id}>
                <td>
                  {renaming?.id === p.id ? (
                    <form
                      className="inline"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (renaming.name.trim()) rename.mutate(renaming);
                      }}
                    >
                      <input aria-label={t.nameLabel} value={renaming.name} maxLength={100} onChange={(e) => setRenaming({ id: p.id, name: e.target.value })} autoFocus />
                      <button type="submit" disabled={rename.isPending}>{t.save}</button>
                      <button type="button" onClick={() => setRenaming(undefined)}>{t.cancel}</button>
                    </form>
                  ) : (
                    p.name
                  )}
                </td>
                <td>{p.deviceType === "multiDevice" ? t.synced : t.deviceOnly}</td>
                <td>{day(p.createdAt)}</td>
                <td>{p.lastUsedAt ? day(p.lastUsedAt) : t.neverUsed}</td>
                <td>
                  <button type="button" aria-label={t.rename(p.name)} onClick={() => { rename.reset(); setRenaming({ id: p.id, name: p.name }); }}>
                    {t.rename(p.name)}
                  </button>{" "}
                  <button type="button" aria-label={t.remove(p.name)} disabled={only} title={only ? t.lastTooltip : undefined} onClick={() => { remove.reset(); setRemoving(p); }}>
                    {t.removeConfirm}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!webauthn.supported() ? <p role="note" className="muted">{t.unsupported}</p> : null}
      <p className="form-actions">
        <button type="button" onClick={() => { add.reset(); add.mutate(); }} disabled={add.isPending || !webauthn.supported()}>
          {t.add}
        </button>
      </p>
      {addOutcome?.kind === "error" ? <p role="alert" className="state-error">{addOutcome.text}</p> : null}
      {addOutcome?.kind === "cancelled" ? <p role="status" className="muted">{t.registerCancelled}</p> : null}
      {rename.isError ? <p role="alert" className="state-error">{writeError(rename.error, t.renameFailed)}</p> : null}
      {remove.isError ? <p role="alert" className="state-error">{writeError(remove.error, t.removeFailed)}</p> : null}
      {removing ? (
        <div className="dialog-backdrop">
          <div className="dialog card" role="dialog" aria-modal="true" aria-label={t.removeTitle}>
            <h2>{t.removeTitle}</h2>
            <p>{t.removeBody(removing.name)}</p>
            <p className="form-actions">
              <button type="button" onClick={() => remove.mutate(removing.id)} disabled={remove.isPending}>
                {t.removeConfirm}
              </button>
              <button type="button" onClick={() => setRemoving(undefined)}>
                {t.cancel}
              </button>
            </p>
          </div>
        </div>
      ) : null}
    </section>
  );
}
