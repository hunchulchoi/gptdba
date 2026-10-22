import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { ApiRequestError } from "../api/http";
import { useEnv } from "../context";
import { messages } from "../i18n/messages";
import { safeNext } from "../lib/safeNext";

export function Login() {
  const { api } = useEnv();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const mutation = useMutation({
    mutationFn: () => api.login(login, password),
    onSuccess: () => {
      client.clear();
      navigate(safeNext(params.get("next")), { replace: true });
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    mutation.mutate();
  };
  const error = mutation.error;
  const errorText = !error ? undefined : error instanceof ApiRequestError && error.status === 401 ? messages.loginFailed : error instanceof ApiRequestError && error.status === 429 ? messages.loginRateLimited : messages.loginError;
  return (
    <div className="login">
      <form onSubmit={submit} className="card">
        <h1>{messages.appName}</h1>
        <label>
          {messages.loginId}
          <input value={login} onChange={(e) => setLogin(e.target.value)} autoComplete="username" autoFocus />
        </label>
        <label>
          {messages.loginPassword}
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" />
        </label>
        {errorText ? <p role="alert" className="state state-error">{errorText}</p> : null}
        <button type="submit" disabled={mutation.isPending || !login || !password}>
          {messages.loginSubmit}
        </button>
      </form>
    </div>
  );
}
