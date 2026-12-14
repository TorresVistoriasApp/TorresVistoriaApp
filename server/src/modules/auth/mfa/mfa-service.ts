import { randomUUID } from "node:crypto";
import type { MfaConfig, MfaKeyRing } from "../../../config/env.ts";
import { Secret } from "../../../config/secret.ts";
import type { Database } from "../../../infra/database/postgres.ts";
import type { AttemptKeys } from "../login/attempt-keys.ts";
import { encodeBase32 } from "./base32.ts";
import { MfaCryptoError } from "./mfa-crypto-error.ts";
import { MfaServiceError, type MfaFailureReason, type MfaRateLimitScope } from "./mfa-errors.ts";
import { sqlMfaRepository, type MfaAccountFacts, type MfaFactorRecord, type MfaQuery, type MfaRepository } from "./mfa-repository.ts";
import { assertMfaSubject, type MfaSubject } from "./mfa-subject.ts";
import { generateRecoveryCodes, hashRecoveryCode, RECOVERY_CODE_COUNT, recoveryCodeLookupHashes } from "./recovery-codes.ts";
import { buildOtpauthUri, generateTotpSecret, verifyTotp as verifyTotpCode } from "./totp.ts";
import { openTotpSecret, sealTotpSecret, type SealedTotpSecret } from "./totp-secret-box.ts";

/**
 * Serviço de MFA TOTP (P1.5.2.3): cadastro, confirmação, verificação com bloqueio de reuso, códigos de
 * recuperação e consulta de estado. Ainda SEM rotas, sem desafio de login (P1.5.2.4) e sem elevação de
 * sessão (P1.5.2.5).
 *
 * Desativação (decisão da P1.5.2.3): uma vez ativo, o MFA continua obrigatório. Nenhuma conta o retira
 * sozinha (INSPECTOR, administrador da plataforma, SUPER_ADMIN ou conta mista, em qualquer ambiente):
 * `disable` sempre recusa um fator ativo, ANTES de olhar a prova, sem efeito colateral. A desativação
 * fica para a recuperação administrativa autorizada (P1.5.2.7).
 *
 * Conta: SEMPRE de um `MfaSubject` (mfa-subject.ts), emitido a partir da identidade validada da
 * requisição; toda operação recusa sujeito forjado. Nenhum id de fator ou código entra pelo chamador:
 * o serviço localiza o fator da própria conta.
 *
 * Transações e travas (ver docs/backend-mfa.md, "Serviço"):
 * - cada operação que muda dados é UMA transação (`db.transaction`): qualquer erro no meio desfaz tudo;
 * - ORDEM GLOBAL de travas: conta (só iniciar e confirmar o cadastro) → fator → códigos de recuperação →
 *   sessões/auditoria. Nenhum fluxo inverte a ordem, então não há ciclo de espera entre fluxos do MFA;
 * - o contador de tentativas (`iam.auth_attempts`) é gravado ANTES e FORA da transação: uma falha ou um
 *   rollback não devolvem a tentativa. O evento `mfa_failed` também é gravado fora (a transação da
 *   tentativa foi desfeita).
 *
 * Tempo do TOTP: relógio do banco (`clock_timestamp()`), o mesmo para todas as instâncias da API.
 *
 * Segredos: o segredo TOTP em claro só existe em `Buffer` durante a operação e é zerado (`fill(0)`) no
 * fim. URI, chave manual e códigos de recuperação saem UMA vez, embrulhados em `Secret` (log, JSON e
 * `util.inspect` mostram `[REDACTED]`). Strings JavaScript são imutáveis e não podem ser zeradas: por
 * isso nada disso é guardado além do retorno. Nada aqui loga código, segredo, URI ou hash.
 *
 * Comparações: TOTP em tempo constante (`verifyTotp`, P1.5.2.1). Código de recuperação: localizado pelo
 * HMAC com chave (`code_hash`), que quem ataca não consegue calcular; o tempo da busca não revela nada
 * sobre o código.
 */

export const MFA_ISSUER = "Torres Vistoria";

/** Tentativas de verificação de código (cada tentativa conta, certa ou errada), por conta e por IP. */
export interface MfaAttemptLimits {
  accountMax: number;
  ipMax: number;
  windowMs: number;
}

export const MFA_ATTEMPT_LIMITS: Readonly<MfaAttemptLimits> = Object.freeze({ accountMax: 5, ipMax: 50, windowMs: 15 * 60_000 });

/**
 * Recomeços de cadastro (M7): cada novo início encerra o pendente anterior, que vira cadastro abandonado.
 * No máximo `maxAbandoned` abandonados por conta numa janela móvel de `windowMs` (contados no banco, com a
 * conta travada). A limpeza dos antigos é administrativa (mfa-retention.ts).
 */
export interface MfaEnrollmentLimits {
  maxAbandoned: number;
  windowMs: number;
}

export const MFA_ENROLLMENT_LIMITS: Readonly<MfaEnrollmentLimits> = Object.freeze({ maxAbandoned: 10, windowMs: 24 * 60 * 60_000 });

/**
 * Margem antes do prazo do cadastro pendente: o serviço recusa a confirmação a menos de 2 s do fim, e o
 * gatilho confere de novo no UPDATE. Sem a margem, a confirmação no último instante viraria erro de
 * restrição (500) em vez de "cadastro expirado".
 */
export const PENDING_EXPIRY_MARGIN_MS = 2_000;

/** Tamanho máximo aceito para um código digitado (acima disso é inválido sem processar). */
const MAX_CODE_INPUT_LENGTH = 64;

export interface MfaLogger {
  warn(object: Record<string, unknown>, message: string): void;
}

/** Prova de posse que um pedido de desativação traria. NÃO é verificada: a desativação própria é sempre recusada. */
export type MfaProof = { readonly type: "totp"; readonly code: string } | { readonly type: "recovery_code"; readonly code: string };

export interface MfaRequestInput {
  /** IP do cliente (`request.ip`): só para o limite por IP e o hash da auditoria. */
  readonly ip: string | undefined;
}

export interface MfaStatus {
  /** Chaves do MFA configuradas (sem elas nenhuma operação de MFA funciona). */
  readonly available: boolean;
  readonly state: "none" | "pending" | "active";
  readonly activatedAt: Date | null;
  readonly recoveryCodesRemaining: number | null;
  readonly pendingExpiresAt: Date | null;
  readonly pendingExpired: boolean;
}

export interface MfaEnrollmentStarted {
  /** URI `otpauth://` (CONTÉM o segredo): só para o QR Code, uma vez. */
  readonly otpauthUri: Secret<string>;
  /** O mesmo segredo em base32, para digitação manual no aplicativo. */
  readonly manualEntryKey: Secret<string>;
  readonly expiresAt: Date;
}

export interface MfaEnrollmentConfirmed {
  readonly activatedAt: Date;
  /** 10 códigos `XXXX-XXXX-XXXX`, exibidos UMA vez (o banco guarda só o HMAC). */
  readonly recoveryCodes: Secret<readonly string[]>;
  /** D13: outras sessões da conta revogadas (`mfa_changed`). */
  readonly otherSessionsRevoked: number;
}

export interface MfaVerified {
  readonly method: "totp" | "recovery_code";
  /** Só para código de recuperação: quantos ainda podem ser usados. */
  readonly recoveryCodesRemaining: number | null;
}

export interface MfaService {
  /** Estado do MFA da conta, sem segredo, ciphertext, nonce, hash ou id interno. */
  getStatus(subject: MfaSubject): Promise<MfaStatus>;
  /** Gera o segredo, grava-o CIFRADO como fator pendente (15 min) e devolve URI e chave UMA vez. */
  startEnrollment(subject: MfaSubject, input: MfaRequestInput): Promise<MfaEnrollmentStarted>;
  /** Confere o primeiro código, ativa o fator, gera os 10 códigos de recuperação e revoga as outras sessões. */
  confirmEnrollment(subject: MfaSubject, input: MfaRequestInput & { readonly code: string }): Promise<MfaEnrollmentConfirmed>;
  /** Confere um código TOTP e grava o passo (o mesmo código nunca vale duas vezes). */
  verifyTotp(subject: MfaSubject, input: MfaRequestInput & { readonly code: string }): Promise<MfaVerified>;
  /** Consome UM código de recuperação, de forma atômica. */
  useRecoveryCode(subject: MfaSubject, input: MfaRequestInput & { readonly code: string }): Promise<MfaVerified>;
  /**
   * Desativação pela PRÓPRIA conta: sempre recusada com fator ativo (`deactivation_not_allowed`), mesmo com
   * prova válida. A recusa vem antes da prova: nenhum código é consumido, nenhum passo é gravado, nenhuma
   * tentativa é contada e nada muda. Sem fator ativo, o motivo diz por quê (não há o que desativar).
   */
  disable(subject: MfaSubject, input: MfaRequestInput & { readonly proof: MfaProof }): Promise<never>;
}

export interface MfaServiceOptions {
  db: Pick<Database, "query" | "transaction">;
  /** Chaves do MFA (`ApiConfig.mfa`). Sem elas: `keys_unavailable` (falha fechada). */
  keys: MfaConfig;
  /** Subchaves HMAC dos contadores e do hash de IP da auditoria. */
  attemptKeys: AttemptKeys;
  limits?: MfaAttemptLimits;
  enrollmentLimits?: MfaEnrollmentLimits;
  issuer?: string;
  logger?: MfaLogger;
  /** Substitui o repositório SQL (testes). */
  repository?: MfaRepository;
  /** Fonte do segredo TOTP (testes). Padrão: 160 bits de `crypto.randomBytes`. */
  generateSecret?: () => Buffer;
}

const positive = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0;

function validateLimits(limits: MfaAttemptLimits): Readonly<MfaAttemptLimits> {
  if (!positive(limits?.accountMax) || !positive(limits?.ipMax) || !positive(limits?.windowMs)) {
    throw new RangeError("Limites de tentativa do MFA inválidos.");
  }
  return Object.freeze({ accountMax: limits.accountMax, ipMax: limits.ipMax, windowMs: limits.windowMs });
}

function validateEnrollmentLimits(limits: MfaEnrollmentLimits): Readonly<MfaEnrollmentLimits> {
  if (!positive(limits?.maxAbandoned) || !positive(limits?.windowMs)) throw new RangeError("Limites de recomeço do cadastro inválidos.");
  return Object.freeze({ maxAbandoned: limits.maxAbandoned, windowMs: limits.windowMs });
}

/** Código TOTP digitado: espaços são ignorados (colar com espaço é comum); o resto é do `verifyTotp`. */
function normalizeTotpInput(code: unknown): string {
  if (typeof code !== "string" || code.length > MAX_CODE_INPUT_LENGTH) return "";
  return code.replace(/\s+/g, "");
}

export function createMfaService(options: MfaServiceOptions): MfaService {
  const { db, attemptKeys } = options;
  if (!db || typeof db.transaction !== "function" || typeof db.query !== "function") throw new TypeError("createMfaService exige db.");
  if (!attemptKeys) throw new TypeError("createMfaService exige attemptKeys.");
  const limits = validateLimits(options.limits ?? MFA_ATTEMPT_LIMITS);
  const enrollmentLimits = validateEnrollmentLimits(options.enrollmentLimits ?? MFA_ENROLLMENT_LIMITS);
  const repo = options.repository ?? sqlMfaRepository;
  const issuer = options.issuer ?? MFA_ISSUER;
  const newSecret = options.generateSecret ?? generateTotpSecret;
  const logger = options.logger;
  const fail = (reason: MfaFailureReason) => new MfaServiceError(reason);

  /** Limite excedido: erro com escopo e espera, e um sinal estruturado no log (base do alerta futuro). */
  function rateLimited(scope: MfaRateLimitScope, retryAfterMs: number): MfaServiceError {
    logger?.warn({ code: "MFA_RATE_LIMITED", scope }, "mfa rate limit exceeded");
    return new MfaServiceError("rate_limited", { retryAfterMs, rateLimitScope: scope });
  }

  function encryptionRing(): MfaKeyRing {
    const ring = options.keys?.encryptionKeys;
    if (!ring) throw fail("keys_unavailable");
    return ring;
  }

  function hmacRing(): MfaKeyRing {
    const ring = options.keys?.recoveryHmacKeys;
    if (!ring) throw fail("keys_unavailable");
    return ring;
  }

  /** Falha criptográfica → motivo fechado (o detalhe vai só para o log, sem dados sensíveis). */
  function cryptoFailure(error: MfaCryptoError, context: { operation: string; factorId: string; keyVersion?: number }): MfaServiceError {
    logger?.warn(
      { code: "MFA_CRYPTO_FAILURE", reason: error.reason, operation: context.operation, factorId: context.factorId, keyVersion: context.keyVersion ?? null },
      "mfa secret protection failed",
    );
    return fail(error.reason === "keys_unavailable" ? "keys_unavailable" : "integrity_failure");
  }

  function sealSecret(secret: Buffer, accountId: string, factorId: string): SealedTotpSecret {
    try {
      return sealTotpSecret(secret, { accountId, factorId }, encryptionRing());
    } catch (error) {
      if (error instanceof MfaCryptoError) throw cryptoFailure(error, { operation: "seal", factorId });
      throw error;
    }
  }

  function openSecret(factor: MfaFactorRecord): Buffer {
    try {
      return openTotpSecret(factor.sealed, { accountId: factor.accountId, factorId: factor.id }, encryptionRing());
    } catch (error) {
      if (error instanceof MfaCryptoError) {
        throw cryptoFailure(error, { operation: "open", factorId: factor.id, keyVersion: factor.sealed.keyVersion });
      }
      throw error;
    }
  }

  /** Conta UMA tentativa (conta + IP) antes de qualquer verificação. Excedido → nada é verificado. */
  async function enforceAttemptLimit(subject: MfaSubject, ip: string | undefined): Promise<void> {
    const counts = await repo.countAttempts(db, {
      accountKey: attemptKeys.mfaAccount(subject.accountId),
      ipKey: attemptKeys.mfaIp(ip),
      windowMs: limits.windowMs,
    });
    const exceeded = counts.filter((count) => count.attemptCount > (count.scope === "mfa_account" ? limits.accountMax : limits.ipMax));
    if (exceeded.length > 0) {
      const worst = exceeded.reduce((a, b) => (b.retryAfterMs > a.retryAfterMs ? b : a));
      throw rateLimited(worst.scope, worst.retryAfterMs);
    }
  }

  /**
   * Executa a tentativa; se ela falhar por código inválido ou já usado, grava `mfa_failed` FORA da
   * transação (desfeita). Falha ao auditar não troca o erro original (só vai ao log, sem dados).
   */
  async function auditingCodeFailure<T>(subject: MfaSubject, ipHash: Buffer, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof MfaServiceError && (error.reason === "invalid_code" || error.reason === "code_already_used")) {
        try {
          await repo.recordEvent(db, { accountId: subject.accountId, event: "mfa_failed", ipHash, sessionId: subject.sessionId });
        } catch {
          logger?.warn({ code: "MFA_AUDIT_FAILED", event: "mfa_failed" }, "mfa failure audit not recorded");
        }
      }
      throw error;
    }
  }

  async function lockActiveAccount(tx: MfaQuery, subject: MfaSubject): Promise<MfaAccountFacts> {
    const account = await repo.lockAccount(tx, subject.accountId);
    if (!account || account.status !== "active") throw fail("account_inactive");
    return account;
  }

  /** Sem fator ativo: o motivo mais preciso (pendente, pendente expirado, desativado, nenhum). */
  async function noActiveFactorFailure(q: MfaQuery, subject: MfaSubject): Promise<MfaServiceError> {
    const inactive = await repo.describeInactiveFactors(q, subject.accountId);
    if (inactive.hasPending) return fail(inactive.pendingExpired ? "enrollment_expired" : "enrollment_pending");
    return fail(inactive.hasDisabled ? "factor_disabled" : "not_enrolled");
  }

  /** Trava o fator ATIVO da conta; sem ele, recusa com o motivo mais preciso. */
  async function lockActiveFactor(tx: MfaQuery, subject: MfaSubject): Promise<MfaFactorRecord> {
    const factor = await repo.lockFactor(tx, subject.accountId, "active");
    if (factor) return factor;
    throw await noActiveFactorFailure(tx, subject);
  }

  /** Confere o código TOTP no instante `nowMs` (relógio do banco). Devolve o passo aceito. Zera o segredo. */
  function acceptTotp(factor: MfaFactorRecord, code: unknown, nowMs: number): number {
    const text = normalizeTotpInput(code);
    const secret = openSecret(factor);
    try {
      const result = verifyTotpCode(secret, text, { nowMs, lastUsedStep: factor.lastUsedStep });
      if (result.ok) return result.step;
      // Só para o motivo interno (a resposta externa é a mesma): o código confere com um passo já aceito?
      if (factor.lastUsedStep !== null && verifyTotpCode(secret, text, { nowMs, lastUsedStep: null }).ok) throw fail("code_already_used");
      throw fail("invalid_code");
    } finally {
      secret.fill(0);
    }
  }

  async function recordTotpUse(tx: MfaQuery, factor: MfaFactorRecord, step: number): Promise<void> {
    // Com o fator travado, a condição `last_used_step < passo` é a última palavra (o gatilho repete a regra).
    if (!(await repo.recordTotpStep(tx, { factorId: factor.id, accountId: factor.accountId, step }))) throw fail("code_already_used");
  }

  /** Consome um código de recuperação do fator JÁ travado (ordem: fator → códigos). */
  async function consumeRecoveryCode(tx: MfaQuery, factor: MfaFactorRecord, code: unknown, ring: MfaKeyRing): Promise<void> {
    const lookups = recoveryCodeLookupHashes(factor.accountId, code, ring);
    if (lookups.length === 0) throw fail("invalid_code");
    try {
      const outcome = await repo.consumeRecoveryCode(tx, { accountId: factor.accountId, factorId: factor.id, lookups });
      if (outcome === "already_used") throw fail("code_already_used");
      if (outcome !== "consumed") throw fail("invalid_code");
    } finally {
      for (const lookup of lookups) lookup.hash.fill(0);
    }
  }

  return {
    async getStatus(subject) {
      assertMfaSubject(subject);
      const rows = await repo.getStatus(db, subject.accountId);
      const active = rows.find((row) => row.status === "active") ?? null;
      const pending = rows.find((row) => row.status === "pending") ?? null;
      return Object.freeze({
        available: Boolean(options.keys?.encryptionKeys && options.keys?.recoveryHmacKeys),
        state: active ? "active" : pending ? "pending" : "none",
        activatedAt: active?.confirmedAt ?? null,
        recoveryCodesRemaining: active?.recoveryCodesRemaining ?? null,
        pendingExpiresAt: pending?.pendingExpiresAt ?? null,
        pendingExpired: pending?.pendingExpired ?? false,
      });
    },

    async startEnrollment(subject, input) {
      assertMfaSubject(subject);
      encryptionRing();
      // O cadastro só começa se a confirmação puder gerar os códigos de recuperação.
      hmacRing();
      const ipHash = attemptKeys.auditIp(input?.ip);
      const secret = newSecret();
      try {
        return await db.transaction(async (tx) => {
          const account = await lockActiveAccount(tx, subject);
          if (await repo.hasActiveFactor(tx, subject.accountId)) throw fail("already_enrolled");
          // Cadastro pendente anterior (expirado ou não) é encerrado: só o novo segredo vale.
          await repo.disablePendingFactors(tx, subject.accountId);
          // M7: limite de cadastros abandonados na janela (o recém-encerrado já conta). Excedido → nada
          // muda (rollback devolve o pendente anterior, que continua confirmável).
          const recent = await repo.countRecentAbandonedEnrollments(tx, {
            accountId: subject.accountId,
            windowMs: enrollmentLimits.windowMs,
          });
          if (recent.abandoned > enrollmentLimits.maxAbandoned) throw rateLimited("mfa_enrollment", recent.retryAfterMs);
          const factorId = randomUUID();
          const sealed = sealSecret(secret, subject.accountId, factorId);
          const inserted = await repo.insertPendingFactor(tx, { factorId, accountId: subject.accountId, sealed });
          await repo.recordEvent(tx, { accountId: subject.accountId, event: "mfa_enrollment_started", ipHash, sessionId: subject.sessionId });
          return Object.freeze({
            otpauthUri: new Secret(buildOtpauthUri({ issuer, accountName: account.email, secret })),
            manualEntryKey: new Secret(encodeBase32(secret, { padding: false })),
            expiresAt: inserted.pendingExpiresAt,
          });
        });
      } finally {
        secret.fill(0);
      }
    },

    async confirmEnrollment(subject, input) {
      assertMfaSubject(subject);
      encryptionRing();
      const ring = hmacRing();
      const ipHash = attemptKeys.auditIp(input?.ip);
      await enforceAttemptLimit(subject, input?.ip);
      return auditingCodeFailure(subject, ipHash, () =>
        db.transaction(async (tx) => {
          await lockActiveAccount(tx, subject); // 1. conta
          const factor = await repo.lockFactor(tx, subject.accountId, "pending"); // 2. fator
          if (!factor) throw fail((await repo.hasActiveFactor(tx, subject.accountId)) ? "already_enrolled" : "enrollment_not_found");
          const nowMs = await repo.databaseNowMs(tx);
          if (nowMs > factor.pendingExpiresAt.getTime() - PENDING_EXPIRY_MARGIN_MS) throw fail("enrollment_expired");
          const step = acceptTotp(factor, input?.code, nowMs);
          const activated = await repo.activateFactor(tx, { factorId: factor.id, accountId: subject.accountId, step });
          if (!activated) throw fail("enrollment_not_found");

          const codes = generateRecoveryCodes(); // 3. códigos (fator já travado)
          const hashes = codes.map((code) => hashRecoveryCode(subject.accountId, code, ring).hash);
          let inserted: number;
          try {
            inserted = await repo.insertRecoveryCodes(tx, { accountId: subject.accountId, factorId: factor.id, keyVersion: ring.activeVersion, hashes });
          } finally {
            for (const hash of hashes) hash.fill(0);
          }
          if (inserted !== RECOVERY_CODE_COUNT) throw new Error("confirmEnrollment: lote de códigos de recuperação incompleto.");

          await repo.recordEvent(tx, { accountId: subject.accountId, event: "mfa_enrolled", ipHash, sessionId: subject.sessionId });
          const otherSessionsRevoked = await repo.revokeOtherSessions(tx, { accountId: subject.accountId, exceptSessionId: subject.sessionId });
          return Object.freeze({
            activatedAt: activated.confirmedAt,
            recoveryCodes: new Secret<readonly string[]>(Object.freeze([...codes])),
            otherSessionsRevoked,
          });
        }),
      );
    },

    async verifyTotp(subject, input) {
      assertMfaSubject(subject);
      encryptionRing();
      const ipHash = attemptKeys.auditIp(input?.ip);
      await enforceAttemptLimit(subject, input?.ip);
      return auditingCodeFailure(subject, ipHash, () =>
        db.transaction(async (tx) => {
          const factor = await lockActiveFactor(tx, subject);
          const nowMs = await repo.databaseNowMs(tx);
          await recordTotpUse(tx, factor, acceptTotp(factor, input?.code, nowMs));
          await repo.recordEvent(tx, { accountId: subject.accountId, event: "mfa_verified", ipHash, sessionId: subject.sessionId });
          return Object.freeze({ method: "totp" as const, recoveryCodesRemaining: null });
        }),
      );
    },

    async useRecoveryCode(subject, input) {
      assertMfaSubject(subject);
      const ring = hmacRing();
      const ipHash = attemptKeys.auditIp(input?.ip);
      await enforceAttemptLimit(subject, input?.ip);
      return auditingCodeFailure(subject, ipHash, () =>
        db.transaction(async (tx) => {
          const factor = await lockActiveFactor(tx, subject); // fator PRIMEIRO
          await consumeRecoveryCode(tx, factor, input?.code, ring); // depois os códigos
          const recoveryCodesRemaining = await repo.countUsableRecoveryCodes(tx, { accountId: subject.accountId, factorId: factor.id });
          await repo.recordEvent(tx, { accountId: subject.accountId, event: "mfa_recovery_used", ipHash, sessionId: subject.sessionId });
          return Object.freeze({ method: "recovery_code" as const, recoveryCodesRemaining });
        }),
      );
    },

    async disable(subject, input) {
      assertMfaSubject(subject);
      const proof = input?.proof;
      if (proof?.type !== "totp" && proof?.type !== "recovery_code") throw new TypeError("disable exige prova de posse (totp ou recovery_code).");
      // Decisão da P1.5.2.3: MFA ativo não sai pela própria conta. A recusa vem ANTES da prova, por leitura
      // simples: nenhuma trava, nenhum código consumido, nenhum passo gravado, nenhuma tentativa contada.
      if (await repo.hasActiveFactor(db, subject.accountId)) {
        logger?.warn({ code: "MFA_SELF_DEACTIVATION_REFUSED" }, "mfa self-deactivation refused");
        throw fail("deactivation_not_allowed");
      }
      throw await noActiveFactorFailure(db, subject);
    },
  };
}
