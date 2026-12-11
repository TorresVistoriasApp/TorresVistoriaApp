/**
 * Falha criptográfica do MFA (P1.5.2.1). A mensagem é SEMPRE a mesma e genérica: nunca segredo, código,
 * chave, ciphertext, nonce ou identificador. O `reason` serve só para teste e log interno (é um código
 * fechado, sem dados), e o chamador o trata como falha fechada.
 */
export type MfaCryptoFailure =
  /** Versão de chave ausente do conjunto configurado (removida cedo demais ou dado adulterado). */
  | "unknown_key_version"
  /** Nonce, ciphertext ou contexto com formato inválido. */
  | "malformed_input"
  /** Autenticação GCM falhou: ciphertext, nonce, AAD ou chave não conferem. */
  | "authentication_failed"
  /** MFA sem chaves configuradas. */
  | "keys_unavailable";

export class MfaCryptoError extends Error {
  readonly reason: MfaCryptoFailure;

  constructor(reason: MfaCryptoFailure) {
    super("Falha na proteção do fator de autenticação.");
    this.name = "MfaCryptoError";
    this.reason = reason;
  }
}
