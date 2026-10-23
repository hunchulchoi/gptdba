import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useNavigate } from "react-router";
import { ApiRequestError } from "../api/http";
import { Logo } from "../components/Logo";
import { useEnv } from "../context";
import { messages, passkeyMessages as t } from "../i18n/messages";
import { urls } from "../lib/urls";
import { registerOutcome, registerPasskey } from "./passkeyRegister";

/** Rendered instead of every route while /auth/me says passkeyEnrollmentRequired. Only registration and logout. */
export function PasskeyEnroll() {
  const { api, webauthn } = useEnv();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [name, setName] = useState("");
  const register = useMutation({
    gcTime: 0,
    mutationFn: () => registerPasskey(api, webauthn, name),
    // The gate disappears once /auth/me no longer asks for enrollment; the URL is untouched, so the requested page shows.
    onSuccess: () => client.invalidateQueries({ queryKey: ["me"] }),
  });
  const leave = () => {
    client.clear();
    navigate(urls.login(), { replace: true });
  };
  const logout = useMutation({
    mutationFn: () => api.logout(),
    onSuccess: leave,
    onError: (e) => {
      if (e instanceof ApiRequestError && e.status === 401) leave();
    },
  });
  const outcome = register.isError ? registerOutcome(register.error) : undefined;
  return (
    <div className="login">
      <section className="card" aria-labelledby="enroll-title">
        <div className="login-header">
          <Logo size={40} />
          <h1 id="enroll-title">{t.enrollTitle}</h1>
        </div>
        <p>{t.enrollIntro}</p>
        <p className="muted">{t.enrollHint}</p>
        {!webauthn.supported() ? <p role="alert" className="state state-error">{t.unsupported}</p> : null}
        <label>
          {t.nameOptional}
          <input value={name} onChange={(e) => setName(e.target.value)} maxLength={100} autoComplete="off" />
        </label>
        {outcome?.kind === "error" ? <p role="alert" className="state state-error">{outcome.text}</p> : null}
        {outcome?.kind === "cancelled" ? <p role="status" className="muted">{t.registerCancelled}</p> : null}
        <p className="form-actions">
          <button type="button" className="primary" onClick={() => { register.reset(); register.mutate(); }} disabled={register.isPending || !webauthn.supported()}>
            {register.isPending ? t.registering : t.register}
          </button>
          <button type="button" onClick={() => logout.mutate()} disabled={logout.isPending}>
            {messages.logout}
          </button>
        </p>
        {logout.isError && !(logout.error instanceof ApiRequestError && logout.error.status === 401) ? <p role="alert" className="state-error">{messages.logoutFailed}</p> : null}
      </section>
    </div>
  );
}
