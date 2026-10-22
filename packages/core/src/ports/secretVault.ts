/** One sealed secret, shaped like a `connection_secrets` row (GPTWEB-17 §2). */
export interface SecretEnvelope {
  algorithm: "aes-256-gcm";
  /** Which master key wrapped the DEK. */
  kekId: string;
  wrappedDek: Buffer;
  nonce: Buffer;
  ciphertext: Buffer;
  authTag: Buffer;
}

/**
 * Seals source-database credentials. The connection id is bound into every ciphertext (AAD), so an envelope copied
 * to another connection fails to open. Implementations must never put the secret or key material into errors or logs.
 */
export interface SecretVault {
  readonly currentKekId: string;
  seal(connectionId: string, secret: string): Promise<SecretEnvelope>;
  open(connectionId: string, envelope: SecretEnvelope): Promise<string>;
  /** True when the envelope was wrapped by a key other than the current one. */
  needsRewrap(envelope: SecretEnvelope): boolean;
  /** Re-wraps the DEK under the current key; the ciphertext stays as it is. */
  rewrap(connectionId: string, envelope: SecretEnvelope): Promise<SecretEnvelope>;
}
