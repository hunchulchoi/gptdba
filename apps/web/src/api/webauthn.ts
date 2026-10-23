import {
  WebAuthnAbortService,
  browserSupportsWebAuthn,
  browserSupportsWebAuthnAutofill,
  startAuthentication,
  startRegistration,
  type AuthenticationResponseJSON,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/browser";

/** Injectable wrapper around @simplewebauthn/browser (AppEnv.webauthn) so tests never touch navigator.credentials. */
export interface Webauthn {
  supported(): boolean;
  autofillSupported(): Promise<boolean>;
  register(options: PublicKeyCredentialCreationOptionsJSON): Promise<RegistrationResponseJSON>;
  authenticate(options: PublicKeyCredentialRequestOptionsJSON, opts?: { autofill?: boolean }): Promise<AuthenticationResponseJSON>;
  /** Aborts a running ceremony (conditional UI on unmount). */
  cancel(): void;
}

export const browserWebauthn: Webauthn = {
  supported: () => browserSupportsWebAuthn(),
  autofillSupported: () => browserSupportsWebAuthnAutofill(),
  register: (optionsJSON) => startRegistration({ optionsJSON }),
  authenticate: (optionsJSON, opts) => startAuthentication({ optionsJSON, useBrowserAutofill: opts?.autofill === true }),
  cancel: () => WebAuthnAbortService.cancelCeremony(),
};

/** The user dismissed or timed out the browser prompt, or the ceremony was aborted: not an error worth a red alert. */
export function isCancelled(error: unknown): boolean {
  return error instanceof Error && (error.name === "NotAllowedError" || error.name === "AbortError");
}
