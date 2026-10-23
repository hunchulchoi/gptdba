import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ApiTokenDto } from "@gptdba/core";
import { useState } from "react";
import { ApiRequestError } from "../api/http";
import { useMyTokens } from "../adminQueries";
import { Loading, QueryError } from "../components/QueryError";
import { useEnv } from "../context";
import { adminMessages, tokenMessages as t } from "../i18n/messages";

const PERIODS = [30, 90, 365] as const;
const day = (iso: string) => new Date(iso).toLocaleDateString("ko-KR");

function statusOf(tok: ApiTokenDto): "active" | "expired" | "revoked" {
  if (tok.revokedAt) return "revoked";
  return new Date(tok.expiresAt).getTime() <= Date.now() ? "expired" : "active";
}

function createError(e: unknown): string {
  if (e instanceof ApiRequestError) {
    if (e.code === "TOKEN_LIMIT") return t.limit;
    return `${t.createFailed}: ${e.message}`;
  }
  return t.createFailed;
}

export function ApiTokens() {
  const { api } = useEnv();
  const qc = useQueryClient();
  const list = useMyTokens();
  const [name, setName] = useState("");
  const [days, setDays] = useState<number>(90);
  // The raw token lives only in this component state: never in the URL, storage or query/mutation cache.
  const [secret, setSecret] = useState<string | undefined>();
  const [copyState, setCopyState] = useState<"idle" | "ok" | "fail">("idle");
  const [revoking, setRevoking] = useState<ApiTokenDto | undefined>();
  const create = useMutation({ gcTime: 0, mutationFn: () => api.createMyToken({ name: name.trim(), expiresInDays: days }) });
  const revoke = useMutation({
    gcTime: 0,
    mutationFn: (id: string) => api.revokeMyToken(id),
    onSuccess: async () => {
      setRevoking(undefined);
      await qc.invalidateQueries({ queryKey: ["me", "tokens"] });
    },
  });

  const submit = async () => {
    if (!name.trim()) return;
    try {
      const res = await create.mutateAsync();
      setSecret(res.secret);
      setCopyState("idle");
      setName("");
      create.reset();
      await qc.invalidateQueries({ queryKey: ["me", "tokens"] });
    } catch {
      // surfaced through create.error
    }
  };
  const closeSecret = () => {
    setSecret(undefined);
    setCopyState("idle");
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret ?? "");
      setCopyState("ok");
    } catch {
      setCopyState("fail");
    }
  };
  const origin = typeof window === "undefined" ? "" : window.location.origin;

  return (
    <section>
      <h2>{t.title}</h2>
      <p>{t.intro}</p>
      {list.isPending ? <Loading /> : list.isError ? <QueryError error={list.error} onRetry={() => void list.refetch()} /> : (
        list.data.tokens.length === 0 ? (
          <p className="muted">{t.none}</p>
        ) : (
          <table className="grid">
            <thead>
              <tr>
                <th>{t.name}</th>
                <th>{t.prefix}</th>
                <th>{t.created}</th>
                <th>{t.expires}</th>
                <th>{t.lastUsed}</th>
                <th>{t.status}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.data.tokens.map((tok) => {
                const st = statusOf(tok);
                return (
                  <tr key={tok.id}>
                    <td>{tok.name}</td>
                    <td>
                      <code>{tok.prefix}</code>
                    </td>
                    <td>{day(tok.createdAt)}</td>
                    <td>{day(tok.expiresAt)}</td>
                    <td>{tok.lastUsedAt ? day(tok.lastUsedAt) : t.neverUsed}</td>
                    <td>{t[st]}</td>
                    <td>
                      {st === "active" ? (
                        <button type="button" onClick={() => { revoke.reset(); setRevoking(tok); }}>
                          {t.revoke}
                        </button>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )
      )}
      <form
        className="adminform"
        onSubmit={(e) => {
          e.preventDefault();
          create.reset();
          void submit();
        }}
      >
        <label>
          {t.nameLabel}
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} required />
        </label>
        <label>
          {t.periodLabel}
          <select value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {PERIODS.map((d) => (
              <option key={d} value={d}>
                {t.days(d)}
              </option>
            ))}
          </select>
        </label>
        <p className="form-actions">
          <button type="submit" disabled={create.isPending}>
            {t.create}
          </button>
        </p>
        {create.isError ? (
          <p role="alert" className="state-error">
            {createError(create.error)}
          </p>
        ) : null}
      </form>
      <h3>{t.setupTitle}</h3>
      <p>{t.setupLeadIn}</p>
      <pre>{`claude mcp add --transport http gptdba ${origin}/mcp --header "Authorization: Bearer <토큰>"`}</pre>
      <p className="muted">{t.setupDocs}</p>
      {secret !== undefined ? (
        <div className="dialog-backdrop">
          <div className="dialog card" role="dialog" aria-modal="true" aria-label={t.secretTitle}>
            <h2>{t.secretTitle}</h2>
            <p role="note">{t.secretWarning}</p>
            <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{secret}</pre>
            <p className="form-actions">
              <button type="button" onClick={() => void copy()}>
                {t.copy}
              </button>
              <button type="button" onClick={closeSecret}>
                {t.close}
              </button>
            </p>
            {copyState === "ok" ? <p role="status">{t.copied}</p> : null}
            {copyState === "fail" ? <p role="alert" className="state-error">{t.copyFailed}</p> : null}
          </div>
        </div>
      ) : null}
      {revoking ? (
        <div className="dialog-backdrop">
          <div className="dialog card" role="dialog" aria-modal="true" aria-label={t.revokeTitle}>
            <h2>{t.revokeTitle}</h2>
            <p>{t.revokeBody(revoking.name)}</p>
            {revoke.isError ? (
              <p role="alert" className="state-error">
                {`${t.revokeFailed}: ${revoke.error instanceof ApiRequestError ? revoke.error.message : ""}`}
              </p>
            ) : null}
            <p className="form-actions">
              <button type="button" onClick={() => revoke.mutate(revoking.id)} disabled={revoke.isPending}>
                {t.revoke}
              </button>
              <button type="button" onClick={() => setRevoking(undefined)}>
                {adminMessages.cancel}
              </button>
            </p>
          </div>
        </div>
      ) : null}
    </section>
  );
}
