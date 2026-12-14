/**
 * Falhas do serviço de MFA (P1.5.2.3).
 *
 * `reason` é um código FECHADO e sem dados, para o log sanitizado e para a camada HTTP das próximas
 * etapas. A mensagem do erro é sempre a mesma e genérica: nunca código digitado, segredo, URI, conta,
 * fator ou detalhe criptográfico.
 *
 * Resposta externa: `publicMfaError(reason)` AGRUPA motivos que quem chama não pode distinguir. Código
 * inválido, código já usado e fator desativado durante a tentativa viram o MESMO erro (sem oráculo de
 * "o código estava certo, mas já foi usado"); chaves ausentes e falha de integridade viram o mesmo
 * "indisponível" (sem revelar configuração nem adulteração).
 */

export const MFA_FAILURE_REASONS = [
  /** Chaves do MFA não configuradas (MFA indisponível; falha fechada). */
  "keys_unavailable",
  /** Conta não está ativa (verificada de novo dentro da transação). */
  "account_inactive",
  /** Nenhum fator: o MFA não foi configurado. */
  "not_enrolled",
  /** Já existe fator ativo: um novo cadastro não é iniciado. */
  "already_enrolled",
  /** Só existe cadastro pendente (ainda não confirmado). */
  "enrollment_pending",
  /** Nenhum cadastro pendente para confirmar. */
  "enrollment_not_found",
  /** Cadastro pendente expirado (15 min). */
  "enrollment_expired",
  /** Código com formato inválido ou que não confere. */
  "invalid_code",
  /** Código que confere, mas já foi usado (TOTP de passo já aceito, ou código de recuperação consumido). */
  "code_already_used",
  /** O fator da conta está desativado. */
  "factor_disabled",
  /** Limite excedido na janela atual: tentativas por conta ou por IP, ou recomeços de cadastro (M7). */
  "rate_limited",
  /** O segredo gravado não decifra (versão de chave ausente, dado adulterado ou malformado). */
  "integrity_failure",
  /**
   * MFA ativo não é retirado pela própria conta (decisão da P1.5.2.3), qualquer que seja o tipo de conta
   * ou o ambiente. Só a recuperação administrativa autorizada (P1.5.2.7) desativa um fator.
   */
  "deactivation_not_allowed",
] as const;

export type MfaFailureReason = (typeof MFA_FAILURE_REASONS)[number];

/** Qual limite foi excedido (base para o bloqueio progressivo e o alerta, P1.5.2.4/P1.5.2.5). */
export type MfaRateLimitScope = "mfa_account" | "mfa_ip" | "mfa_enrollment";

const GENERIC_MESSAGE = "Não foi possível concluir a operação de verificação em duas etapas.";

export class MfaServiceError extends Error {
  readonly reason: MfaFailureReason;
  /** Só em `rate_limited`: milissegundos até o limite liberar. */
  readonly retryAfterMs: number | null;
  /** Só em `rate_limited`: o limite excedido. */
  readonly rateLimitScope: MfaRateLimitScope | null;

  constructor(reason: MfaFailureReason, options: { retryAfterMs?: number; rateLimitScope?: MfaRateLimitScope } = {}) {
    super(GENERIC_MESSAGE);
    this.name = "MfaServiceError";
    this.reason = reason;
    const limited = reason === "rate_limited";
    this.retryAfterMs = limited && Number.isFinite(options.retryAfterMs) ? Math.max(0, options.retryAfterMs!) : null;
    this.rateLimitScope = limited ? (options.rateLimitScope ?? null) : null;
  }
}

export function isMfaServiceError(value: unknown, ...reasons: MfaFailureReason[]): value is MfaServiceError {
  return value instanceof MfaServiceError && (reasons.length === 0 || reasons.includes(value.reason));
}

/** Resposta externa (para a camada HTTP): status, código público e mensagem genérica. */
export interface PublicMfaError {
  readonly statusCode: number;
  readonly code: string;
  readonly message: string;
}

const INVALID_CODE: PublicMfaError = Object.freeze({
  statusCode: 400,
  code: "MFA_CODE_INVALID",
  message: "Código inválido ou expirado.",
});
const NOT_ENROLLED: PublicMfaError = Object.freeze({
  statusCode: 409,
  code: "MFA_NOT_ENROLLED",
  message: "A verificação em duas etapas não está ativa nesta conta.",
});
const ENROLLMENT_INVALID: PublicMfaError = Object.freeze({
  statusCode: 409,
  code: "MFA_ENROLLMENT_INVALID",
  message: "Cadastro expirado ou inexistente. Inicie o cadastro novamente.",
});
const UNAVAILABLE: PublicMfaError = Object.freeze({
  statusCode: 503,
  code: "MFA_UNAVAILABLE",
  message: "Verificação em duas etapas temporariamente indisponível.",
});

const PUBLIC_ERRORS: Readonly<Record<MfaFailureReason, PublicMfaError>> = Object.freeze({
  keys_unavailable: UNAVAILABLE,
  integrity_failure: UNAVAILABLE,
  account_inactive: Object.freeze({ statusCode: 401, code: "UNAUTHORIZED", message: "Autenticação necessária." }),
  not_enrolled: NOT_ENROLLED,
  enrollment_pending: NOT_ENROLLED,
  already_enrolled: Object.freeze({
    statusCode: 409,
    code: "MFA_ALREADY_ENROLLED",
    message: "A verificação em duas etapas já está ativa nesta conta.",
  }),
  enrollment_not_found: ENROLLMENT_INVALID,
  enrollment_expired: ENROLLMENT_INVALID,
  invalid_code: INVALID_CODE,
  code_already_used: INVALID_CODE,
  factor_disabled: INVALID_CODE,
  rate_limited: Object.freeze({
    statusCode: 429,
    code: "MFA_RATE_LIMITED",
    message: "Muitas tentativas. Aguarde alguns minutos e tente novamente.",
  }),
  deactivation_not_allowed: Object.freeze({
    statusCode: 403,
    code: "MFA_DEACTIVATION_NOT_ALLOWED",
    message: "A verificação em duas etapas não pode ser desativada pela própria conta. Procure o suporte para a recuperação.",
  }),
});

/** Motivo interno → resposta externa genérica. Motivo desconhecido → indisponível (falha fechada). */
export function publicMfaError(reason: MfaFailureReason): PublicMfaError {
  return Object.prototype.hasOwnProperty.call(PUBLIC_ERRORS, reason) ? PUBLIC_ERRORS[reason] : UNAVAILABLE;
}
