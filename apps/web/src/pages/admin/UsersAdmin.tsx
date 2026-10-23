import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import type { UserAdminDto, UserUpdateDto } from "@gptdba/core";
import { Loading, QueryError } from "../../components/QueryError";
import { ApiRequestError } from "../../api/http";
import { useEnv } from "../../context";
import { adminMessages as t, passkeyMessages as pt } from "../../i18n/messages";
import { useMe } from "../../queries";
import { useUserPasskeys, useUserSearch } from "../../adminQueries";
import { AdminNav } from "./AdminNav";
import { passwordProblem, reasonOf } from "./errors";

const LIMIT = 50;
const isAdminDto = (u: unknown): u is UserAdminDto => typeof u === "object" && u !== null && "disabled" in u;

export function UsersAdmin() {
  const [q, setQ] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const users = useUserSearch(q.trim(), LIMIT);
  const rows = (users.data?.users ?? []).filter(isAdminDto);
  const selected = rows.find((u) => u.id === editing);
  return (
    <section>
      <h1>{t.usersTitle}</h1>
      <AdminNav />
      <label>
        {t.userSearchLabel}
        <input value={q} onChange={(e) => setQ(e.target.value)} />
      </label>
      {users.isPending ? <Loading /> : null}
      {users.isError ? <QueryError error={users.error} onRetry={() => void users.refetch()} /> : null}
      {users.isSuccess ? (
        <table className="grid">
          <thead>
            <tr>
              <th>{t.userLogin}</th>
              <th>{t.userDisplayName}</th>
              <th>{t.userStatus}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.map((u) => (
              <tr key={u.id}>
                <td>{u.login}</td>
                <td>{u.displayName}</td>
                <td>
                  {u.isSystemAdmin ? <span className="badge">{t.userIsAdmin}</span> : null} {u.disabled ? <span className="badge badge-failed">{t.userDisabled}</span> : null}
                </td>
                <td>
                  <button type="button" aria-label={t.userEdit(u.login)} onClick={() => setEditing(u.id)}>
                    {t.userEdit(u.login)}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {selected ? <EditPanel key={selected.id} user={selected} onClose={() => setEditing(null)} /> : null}
      <CreateForm />
    </section>
  );
}

function CreateForm() {
  const { api } = useEnv();
  const client = useQueryClient();
  const [login, setLogin] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [password, setPassword] = useState("");
  const [isSystemAdmin, setAdmin] = useState(false);
  const secret = useRef("");
  const create = useMutation({
    gcTime: 0,
    mutationFn: () => api.createUser({ login: login.trim(), displayName: displayName.trim(), password: secret.current, ...(isSystemAdmin ? { isSystemAdmin: true } : {}) }),
    onSettled: () => {
      secret.current = "";
    },
    onSuccess: async () => {
      setLogin("");
      setDisplayName("");
      setPassword("");
      setAdmin(false);
      await client.invalidateQueries({ queryKey: ["users"] });
    },
  });
  const error = create.error;
  const [clientError, setClientError] = useState<string | undefined>();
  const text = error instanceof ApiRequestError && error.status === 409 ? t.userLoginTaken : reasonOf(error);
  return (
    <form
      className="adminform card"
      onSubmit={(e) => {
        e.preventDefault();
        const problem = passwordProblem(password);
        setClientError(problem);
        if (!problem) {
          secret.current = password;
          create.mutate();
        }
      }}
    >
      <h2>{t.userCreate}</h2>
      <label>
        {t.userLogin}
        <input value={login} onChange={(e) => setLogin(e.target.value)} autoComplete="off" required />
      </label>
      <label>
        {t.userDisplayName}
        <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} required />
      </label>
      <label>
        {t.userInitialPassword}
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" required />
      </label>
      <label className="inline">
        <input type="checkbox" checked={isSystemAdmin} onChange={(e) => setAdmin(e.target.checked)} /> {t.userIsAdmin}
      </label>
      <p className="form-actions">
        <button type="submit" disabled={create.isPending}>
          {t.userCreate}
        </button>
      </p>
      {clientError ? (
        <p role="alert" className="state-error">
          {clientError}
        </p>
      ) : null}
      {create.isError ? (
        <p role="alert" className="state-error">
          {t.userCreateFailed}
          {text ? `: ${text}` : ""}
        </p>
      ) : null}
    </form>
  );
}

function UserPasskeys({ user }: { user: UserAdminDto }) {
  const { api } = useEnv();
  const client = useQueryClient();
  const list = useUserPasskeys(user.id);
  const [confirming, setConfirming] = useState(false);
  const wipe = useMutation({
    gcTime: 0,
    mutationFn: () => api.deleteUserPasskeys(user.id),
    onSuccess: async () => {
      setConfirming(false);
      await client.invalidateQueries({ queryKey: ["users", "passkeys", user.id] });
    },
  });
  const count = list.data?.passkeys.length;
  return (
    <div>
      <h3>{pt.title}</h3>
      {list.isError ? <QueryError error={list.error} onRetry={() => void list.refetch()} /> : <p>{count === undefined ? "…" : pt.count(count)}</p>}
      <p className="form-actions">
        <button type="button" disabled={!count} onClick={() => { wipe.reset(); setConfirming(true); }}>
          {pt.deleteAll}
        </button>
      </p>
      {wipe.isError ? <p role="alert" className="state-error">{pt.deleteAllFailed}</p> : null}
      {confirming ? (
        <div className="dialog-backdrop">
          <div className="dialog card" role="dialog" aria-modal="true" aria-label={pt.deleteAllTitle}>
            <h2>{pt.deleteAllTitle}</h2>
            <p>{pt.deleteAllBody(user.login)}</p>
            <p className="form-actions">
              <button type="button" onClick={() => wipe.mutate()} disabled={wipe.isPending}>
                {pt.deleteAllConfirm}
              </button>
              <button type="button" onClick={() => setConfirming(false)}>
                {t.cancel}
              </button>
            </p>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function EditPanel({ user, onClose }: { user: UserAdminDto; onClose(): void }) {
  const { api } = useEnv();
  const client = useQueryClient();
  const me = useMe().data;
  const self = me?.user.id === user.id;
  const [displayName, setDisplayName] = useState(user.displayName);
  const [isSystemAdmin, setAdmin] = useState(user.isSystemAdmin);
  const [disabled, setDisabled] = useState(user.disabled);
  const [password, setPassword] = useState("");
  const [note, setNote] = useState<"saved" | "reset" | null>(null);
  const [clientError, setClientError] = useState<string | undefined>();
  const secret = useRef("");
  const update = useMutation({
    gcTime: 0,
    // `reset` carries no value: the new password is read from a ref so it never enters the MutationCache.
    mutationFn: (v: { body: UserUpdateDto; reset?: boolean }) => api.updateUser(user.id, v.reset ? { password: secret.current } : v.body),
    onSettled: () => {
      secret.current = "";
    },
    onSuccess: async (_saved, v) => {
      setNote(v.reset ? "reset" : "saved");
      if (v.reset) setPassword("");
      await client.invalidateQueries({ queryKey: ["users"] });
    },
  });
  const save = () => {
    setNote(null);
    const body: UserUpdateDto = {};
    if (displayName.trim() !== user.displayName) body.displayName = displayName.trim();
    if (isSystemAdmin !== user.isSystemAdmin) body.isSystemAdmin = isSystemAdmin;
    if (disabled !== user.disabled) body.disabled = disabled;
    update.mutate({ body });
  };
  const reason = reasonOf(update.error);
  return (
    <section role="region" aria-label={t.userEditTitle} className="card adminform">
      <h2>
        {t.userEditTitle}: {user.login}
      </h2>
      <label>
        {t.userDisplayName}
        <input value={displayName} onChange={(e) => setDisplayName(e.target.value)} />
      </label>
      <label className="inline">
        <input type="checkbox" checked={isSystemAdmin} disabled={self} onChange={(e) => setAdmin(e.target.checked)} /> {t.userIsAdmin}
      </label>
      <label className="inline">
        <input type="checkbox" checked={disabled} disabled={self} onChange={(e) => setDisabled(e.target.checked)} /> {t.userDisabled}
      </label>
      {self ? <p className="muted">{t.userSelfNote}</p> : null}
      <p className="muted">{t.userResetNote}</p>
      <p className="form-actions">
        <button type="button" onClick={save} disabled={update.isPending}>
          {t.save}
        </button>
        <button type="button" onClick={onClose}>
          {t.userClose}
        </button>
      </p>
      <label>
        {t.passwordNew}
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
      </label>
      <p className="form-actions">
        <button
          type="button"
          disabled={update.isPending || password === ""}
          onClick={() => {
            setNote(null);
            const problem = passwordProblem(password);
            setClientError(problem);
            if (!problem) {
              secret.current = password;
              update.mutate({ body: {}, reset: true });
            }
          }}
        >
          {t.userResetPassword}
        </button>
      </p>
      <UserPasskeys user={user} />
      {clientError ? (
        <p role="alert" className="state-error">
          {clientError}
        </p>
      ) : null}
      {update.isError ? (
        <p role="alert" className="state-error">
          {t.userUpdateFailed}
          {reason ? `: ${reason}` : ""}
        </p>
      ) : null}
      {note && !update.isError ? <p role="status">{note === "reset" ? t.accountChanged : t.saved}</p> : null}
    </section>
  );
}
