import { ApiRequestError } from "../api/http";
import { isCancelled } from "../api/webauthn";
import type { Api } from "../api/endpoints";
import type { Webauthn } from "../api/webauthn";
import { passkeyMessages as t } from "../i18n/messages";

/** options -> browser ceremony -> verify. Rejects with the original error (NotAllowedError when the user cancels). */
export async function registerPasskey(api: Api, webauthn: Webauthn, name?: string) {
  const options = await api.passkeyRegisterOptions();
  const response = await webauthn.register(options);
  return api.passkeyRegisterVerify(response, name?.trim() || undefined);
}

export type RegisterOutcome = { kind: "cancelled" } | { kind: "error"; text: string };

/** Maps a registration failure to text; a cancelled prompt is calm (status), everything else an alert. */
export function registerOutcome(error: unknown): RegisterOutcome {
  if (isCancelled(error)) return { kind: "cancelled" };
  if (error instanceof ApiRequestError && error.code === "PASSKEY_LIMIT") return { kind: "error", text: t.limit };
  const detail = error instanceof ApiRequestError ? error.message : error instanceof Error ? error.name : "";
  return { kind: "error", text: `${t.registerFailed}${detail ? `: ${detail}` : ""}` };
}
