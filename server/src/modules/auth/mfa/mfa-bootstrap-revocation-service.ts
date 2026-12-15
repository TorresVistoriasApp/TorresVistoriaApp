import type { MfaConfig } from "../../../config/env.ts";
import { DatabaseQueryError, type Database } from "../../../infra/database/postgres.ts";
import type { AttemptKeys } from "../login/attempt-keys.ts";
import { assertRecentMfaGrant, confirmRecentMfa, type RecentMfaGrant } from "../session/recent-mfa.ts";
import { createMfaAttemptGuard } from "./mfa-attempts.ts";
import {
  findBootstrapTarget,
  insertBootstrapRevocationProof,
  listOpenBootstrapAuthorizations,
  lockBootstrapAuthorization,
  lockRevocationAccounts,
  sessionBornWithMfa,
  type BootstrapAuthorizationState,
  type OpenBootstrapAuthorization,
} from "./mfa-bootstrap-revocation-repository.ts";
import { BOOTSTRAP_ISSUER_SQL, REVOKE_BOOTSTRAP_SQL } from "./mfa-bootstrap.ts";
import { MfaServiceError } from "./mfa-errors.ts";
import { MFA_LOCKOUT_POLICY, type MfaLockoutPolicy } from "./mfa-lockout.ts";
import { sqlMfaRepository, type MfaRepository } from "./mfa-repository.ts";
import { MFA_ATTEMPT_LIMITS, type MfaAttemptLimits, type MfaLogger } from "./mfa-service.ts";
import { assertMfaSubject, type MfaSubject } from "./mfa-subject.ts";
import { createMfaVerifier } from "./mfa-verification.ts";

/**
 * Primeira operação N5 (P1.5.2.5.6): o administrador da plataforma revoga uma autorização de bootstrap do MFA, com
 * um código TOTP novo enviado na própria requisição.
 *
 * Quem: conta e sessão SEMPRE do `MfaSubject` (principal validado) e do `RecentMfaGrant` (direito N4 da mesma
 * sessão), ambos nominais; do cliente só vêm o id da autorização e o código. Só TOTP: não há caminho para código de
 * recuperação. O fator ativo é exigido em TODOS os ambientes (o direito N4 sem fator, aceito fora de production,
 * não basta aqui).
 *
 * UMA transação, nesta ordem de travas (contas → fator → sessão → elevação → autorização → prova):
 * 1. fora dela, só leitura: limite de falhas (conta e IP);
 * 2. contas do alvo e do autor, FOR KEY SHARE (evita o deadlock com a exclusão de uma delas);
 * 3. fator ATIVO do autor; limite de novo, em série com toda prova da conta;
 * 4. N4 reconferido (sessão e elevação travadas), sessão nascida do login com MFA e autor ainda autorizado;
 * 5. TOTP: confere e grava o passo. Inválido ou reutilizado: só a falha e `mfa_failed` são confirmadas;
 * 6. autorização travada; precisa existir, estar aberta e não ser da própria conta;
 * 7. prova N5 e revogação (`REVOKE_BOOTSTRAP_SQL`). O banco vincula as duas e grava `mfa_bootstrap_revoked`;
 * 8. COMMIT: o banco recusa prova sem revogação.
 * Qualquer recusa a partir do passo 6 desfaz TUDO, inclusive o consumo do código (que continua utilizável).
 *
 * O estado da autorização (inexistente, consumida, expirada, revogada) só é revelado DEPOIS de um código válido.
 *
 * Erros do banco (B2 da revisão da P1.5.2.5.5): as regras são conferidas antes de cada escrita, com as linhas já
 * travadas, então um 23514/23505 que ainda apareça é corrida ou defeito, nunca um motivo a adivinhar. Vira
 * `conflict` com a ETAPA em que ocorreu, só no log; o cliente recebe uma resposta genérica.
 */

export type BootstrapRevocationInvalidReason = "invalid_code" | "code_already_used" | "factor_unavailable";
export type BootstrapRevocationStage = "proof" | "revocation" | "commit" | "deadlock";

export type BootstrapRevocationResult =
  | { ok: true }
  | { ok: false; kind: "invalid"; reason: BootstrapRevocationInvalidReason }
  | { ok: false; kind: "rate_limited"; scope: "mfa_account" | "mfa_ip"; retryAfterMs: number }
  /** A sessão não nasceu do login com MFA: é preciso entrar de novo com o segundo fator. */
  | { ok: false; kind: "mfa_login_required" }
  /** O autor deixou de ser administrador ativo da plataforma com MFA, ou a autorização é da própria conta. */
  | { ok: false; kind: "not_allowed"; reason: "author_not_authorized" | "own_account" }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "not_open"; state: Exclude<BootstrapAuthorizationState, "open"> }
  | { ok: false; kind: "conflict"; stage: BootstrapRevocationStage }
  | { ok: false; kind: "unavailable"; reason: "keys_unavailable" | "integrity_failure" };

export interface BootstrapRevocationInput {
  subject: MfaSubject;
  recentMfa: RecentMfaGrant;
  authorizationId: string;
  code: string;
  ip: string | undefined;
}

export interface BootstrapRevocationService {
  listOpen(): Promise<{ authorizations: OpenBootstrapAuthorization[]; hasMore: boolean }>;
  revoke(input: BootstrapRevocationInput): Promise<BootstrapRevocationResult>;
}

export interface BootstrapRevocationServiceOptions {
  db: Pick<Database, "query" | "transaction">;
  keys: MfaConfig;
  attemptKeys: AttemptKeys;
  limits?: MfaAttemptLimits;
  lockout?: MfaLockoutPolicy;
  logger?: MfaLogger;
  /** Substitui o repositório de fatores (testes). */
  repository?: MfaRepository;
}

/** Fim da transação sem revogação: rollback (o código não é gasto). */
class RevocationAbort extends Error {
  readonly result: BootstrapRevocationResult;

  constructor(result: Extract<BootstrapRevocationResult, { ok: false }>) {
    super(result.kind);
    this.result = result;
  }
}

const isCodeFailure = (error: unknown): error is MfaServiceError =>
  error instanceof MfaServiceError && (error.reason === "invalid_code" || error.reason === "code_already_used");

const hasSqlState = (error: unknown, ...states: string[]): boolean =>
  error instanceof DatabaseQueryError && states.some((state) => error.code === `PG_${state}`);

/** Recusa do banco (CHECK/gatilho ou UNIQUE) numa etapa já conferida → conflito com a etapa; o resto propaga. */
async function atStage<T>(stage: BootstrapRevocationStage, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (hasSqlState(error, "23514", "23505")) throw new RevocationAbort({ ok: false, kind: "conflict", stage });
    throw error;
  }
}

export function createBootstrapRevocationService(options: BootstrapRevocationServiceOptions): BootstrapRevocationService {
  const { db, attemptKeys, logger } = options;
  if (!db || typeof db.transaction !== "function" || typeof db.query !== "function") throw new TypeError("createBootstrapRevocationService exige db.");
  if (!attemptKeys) throw new TypeError("createBootstrapRevocationService exige attemptKeys.");
  const repo = options.repository ?? sqlMfaRepository;
  const verifier = createMfaVerifier({ keys: options.keys, repository: repo, logger });
  const guard = createMfaAttemptGuard({
    repository: repo,
    attemptKeys,
    limits: options.limits ?? MFA_ATTEMPT_LIMITS,
    lockout: options.lockout ?? MFA_LOCKOUT_POLICY,
    logger,
  });

  return {
    listOpen: () => listOpenBootstrapAuthorizations(db),

    async revoke(input) {
      assertMfaSubject(input.subject);
      assertRecentMfaGrant(input.recentMfa);
      const { accountId, sessionId } = input.subject;
      if (input.recentMfa.accountId !== accountId || input.recentMfa.sessionId !== sessionId) {
        throw new TypeError("O direito N4 precisa ser da mesma sessão do sujeito.");
      }
      const { authorizationId } = input;
      const ipHash = attemptKeys.auditIp(input.ip);
      /** Callback concluído: um erro depois disso é do COMMIT. */
      let committing = false;
      try {
        // Chaves antes de tudo: sem elas, nada é lido nem contado.
        verifier.encryptionRing();

        // 1. recusa barata, só leitura
        const keys = guard.keysFor(accountId, input.ip);
        const before = await guard.check(db, keys);
        if (before) {
          logger?.warn({ code: "MFA_RATE_LIMITED", scope: before.scope }, "mfa bootstrap revocation rate limited");
          return { ok: false, kind: "rate_limited", ...before };
        }

        return await db.transaction(async (tx): Promise<BootstrapRevocationResult> => {
          // 2. contas antes de qualquer outra trava (alvo inexistente só é informado depois do código)
          await lockRevocationAccounts(tx, [accountId, await findBootstrapTarget(tx, authorizationId)]);
          // 3. fator, e o limite em série
          const factor = await verifier.lockActiveFactor(tx, accountId);
          const limited = await guard.check(tx, keys);
          if (limited) return { ok: false, kind: "rate_limited", ...limited };
          // 4. N4 (403 MFA_ELEVATION_REQUIRED com rollback), origem da sessão e autoridade
          await confirmRecentMfa(tx, input.recentMfa);
          if (!(await sessionBornWithMfa(tx, { sessionId, accountId }))) throw new RevocationAbort({ ok: false, kind: "mfa_login_required" });
          const author = await tx.query<{ authorized: boolean }>(BOOTSTRAP_ISSUER_SQL, [accountId]);
          if (author.rows[0]?.authorized !== true) throw new RevocationAbort({ ok: false, kind: "not_allowed", reason: "author_not_authorized" });

          // 5. TOTP (nada foi gravado antes dele)
          let totpStep: number;
          try {
            totpStep = verifier.acceptTotp(factor, input.code, await repo.databaseNowMs(tx));
            await verifier.recordTotpUse(tx, factor, totpStep);
          } catch (error) {
            if (!isCodeFailure(error)) throw error;
            await guard.recordFailure(tx, keys, { accountId, ipHash, sessionId });
            return { ok: false, kind: "invalid", reason: error.reason as BootstrapRevocationInvalidReason };
          }

          // 6. autorização
          const authorization = await lockBootstrapAuthorization(tx, authorizationId);
          if (!authorization) throw new RevocationAbort({ ok: false, kind: "not_found" });
          if (authorization.state !== "open") throw new RevocationAbort({ ok: false, kind: "not_open", state: authorization.state });
          if (authorization.accountId === accountId) throw new RevocationAbort({ ok: false, kind: "not_allowed", reason: "own_account" });

          // 7. prova e revogação. O SQL revoga a autorização ABERTA da conta alvo: é esta, porque há no máximo uma
          //    aberta por conta e ela está travada. O gatilho exige a prova com ESTA autorização como alvo.
          await atStage("proof", insertBootstrapRevocationProof(tx, { accountId, sessionId, factorId: factor.id, totpStep, authorizationId }));
          const revoked = await atStage("revocation", tx.query<{ revoked: number }>(REVOKE_BOOTSTRAP_SQL, [authorization.accountId, accountId]));
          if (revoked.rows[0]?.revoked !== 1) throw new RevocationAbort({ ok: false, kind: "conflict", stage: "revocation" });
          committing = true;
          return { ok: true };
        });
      } catch (error) {
        if (error instanceof RevocationAbort) return error.result;
        if (committing && hasSqlState(error, "23514", "23503")) return { ok: false, kind: "conflict", stage: "commit" };
        if (hasSqlState(error, "40P01")) return { ok: false, kind: "conflict", stage: "deadlock" };
        if (error instanceof MfaServiceError) {
          if (error.reason === "keys_unavailable" || error.reason === "integrity_failure") return { ok: false, kind: "unavailable", reason: error.reason };
          // Sem fator ativo (nunca cadastrado, pendente, desativado): mesma resposta genérica do código inválido.
          return { ok: false, kind: "invalid", reason: "factor_unavailable" };
        }
        throw error;
      }
    },
  };
}
