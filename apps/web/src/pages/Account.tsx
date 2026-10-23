import { useMutation } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { ApiRequestError } from "../api/http";
import { Loading, QueryError } from "../components/QueryError";
import { useEnv } from "../context";
import { adminMessages as t } from "../i18n/messages";
import { useMe } from "../queries";
import { ApiTokens } from "./ApiTokens";
import { Passkeys } from "./Passkeys";
import { passwordProblem, reasonOf } from "./admin/errors";

export function Account() {
  const { api } = useEnv();
  const me = useMe();
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [mismatch, setMismatch] = useState(false);
  const [clientError, setClientError] = useState<string | undefined>();
  const secrets = useRef({ current: "", next: "" });
  const change = useMutation({
    gcTime: 0,
    mutationFn: () => api.changePassword({ currentPassword: secrets.current.current, newPassword: secrets.current.next }),
    onSettled: () => {
      secrets.current = { current: "", next: "" };
    },
    onSuccess: () => {
      setCurrent("");
      setNext("");
      setConfirm("");
    },
  });
  if (me.isPending) return <Loading />;
  if (me.isError) return <QueryError error={me.error} onRetry={() => void me.refetch()} />;
  const error = change.error;
  const text =
    error instanceof ApiRequestError
      ? error.status === 403
        ? t.accountWrongCurrent
        : reasonOf(error)
      : undefined;
  return (
    <section>
      <h1>{t.accountTitle}</h1>
      <dl className="props">
        <dt>{t.userLogin}</dt>
        <dd>{me.data.user.login}</dd>
        <dt>{t.userDisplayName}</dt>
        <dd>{me.data.user.displayName}</dd>
      </dl>
      <h2>{t.accountPasswordTitle}</h2>
      <form
        className="adminform"
        onSubmit={(e) => {
          e.preventDefault();
          change.reset();
          if (next !== confirm) {
            setMismatch(true);
            return;
          }
          setMismatch(false);
          const problem = passwordProblem(next);
          setClientError(problem);
          if (!problem) {
            secrets.current = { current, next };
            change.mutate();
          }
        }}
      >
        <label>
          {t.accountCurrent}
          <input type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
        </label>
        <label>
          {t.accountNew}
          <input type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" required />
        </label>
        <label>
          {t.accountConfirm}
          <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required />
        </label>
        <p className="form-actions">
          <button type="submit" disabled={change.isPending}>
            {t.accountChange}
          </button>
        </p>
        {mismatch ? (
          <p role="alert" className="state-error">
            {t.accountMismatch}
          </p>
        ) : null}
        {clientError ? (
          <p role="alert" className="state-error">
            {clientError}
          </p>
        ) : null}
        {change.isError ? (
          <p role="alert" className="state-error">
            {error instanceof ApiRequestError && error.status === 403 ? text : `${t.accountChangeFailed}${text ? `: ${text}` : ""}`}
          </p>
        ) : null}
        {change.isSuccess ? <p role="status">{t.accountChanged}</p> : null}
      </form>
      <Passkeys />
      <ApiTokens />
    </section>
  );
}
