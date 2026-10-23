import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { ApiRequestError } from "../api/http";
import { isCancelled } from "../api/webauthn";
import { useEnv } from "../context";
import { messages, passkeyMessages as pt } from "../i18n/messages";
import { safeNext } from "../lib/safeNext";
import { Logo } from "../components/Logo";

export function Login() {
  const { api, webauthn } = useEnv();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const [login, setLogin] = useState("");
  const [password, setPassword] = useState("");
  const mutation = useMutation({
    mutationFn: () => api.login(login, password),
    onSuccess: () => doneRef.current(),
  });
  const done = () => {
    client.clear();
    navigate(safeNext(params.get("next")), { replace: true });
  };
  const doneRef = useRef(done);
  doneRef.current = done;
  const supported = webauthn.supported();
  const [autofill, setAutofill] = useState(false);
  const passkey = useMutation({
    mutationFn: async () => {
      const options = await api.passkeyLoginOptions();
      const response = await webauthn.authenticate(options, { autofill: false });
      return api.passkeyLoginVerify(response);
    },
    onSuccess: done,
  });
  // Conditional UI: the browser offers saved passkeys in the username field's autofill list.
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        if (!webauthn.supported() || !(await webauthn.autofillSupported()) || !alive) return;
        setAutofill(true);
        const options = await api.passkeyLoginOptions();
        const response = await webauthn.authenticate(options, { autofill: true });
        if (!alive) return;
        await api.passkeyLoginVerify(response);
        if (alive) doneRef.current();
      } catch {
        // aborted (button pressed, unmount) or dismissed: the button and the password form still work
      }
    })();
    return () => {
      alive = false;
      webauthn.cancel();
    };
  }, [api, webauthn]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    mutation.mutate();
  };
  const error = mutation.error;
  const passkeyRequired = error instanceof ApiRequestError && error.status === 401 && error.code === "PASSKEY_REQUIRED";
  const passkeyCancelled = passkey.isError && isCancelled(passkey.error);
  const passkeyErrorText = passkey.isError && !passkeyCancelled ? (passkey.error instanceof ApiRequestError && passkey.error.status === 429 ? messages.loginRateLimited : pt.loginFailed) : undefined;
  const errorText = !error ? undefined : passkeyRequired ? pt.loginRequired : error instanceof ApiRequestError && error.status === 401 ? messages.loginFailed : error instanceof ApiRequestError && error.status === 429 ? messages.loginRateLimited : messages.loginError;
  return (
    <div className="login">
      <form onSubmit={submit} className="card">
        <div className="login-header">
          <Logo size={40} />
          <h1>{messages.appName}</h1>
        </div>
        <button type="button" className={passkeyRequired ? "primary emphasized" : "primary"} onClick={() => { mutation.reset(); passkey.reset(); passkey.mutate(); }} disabled={!supported || passkey.isPending}>
          {pt.loginButton}
        </button>
        {!supported ? <p role="note" className="muted">{pt.unsupported}</p> : null}
        {passkeyErrorText ? <p role="alert" className="state state-error">{passkeyErrorText}</p> : null}
        {passkeyCancelled ? <p role="status" className="muted">{pt.loginCancelled}</p> : null}
        <p className="muted">{pt.orPassword}</p>
        <label>
          {messages.loginId}
          <input value={login} onChange={(e) => setLogin(e.target.value)} autoComplete={autofill ? "username webauthn" : "username"} autoFocus />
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
