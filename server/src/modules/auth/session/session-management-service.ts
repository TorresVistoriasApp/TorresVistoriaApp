import type { Database } from "../../../infra/database/postgres.ts";
import type { AttemptKeys } from "../login/attempt-keys.ts";
import type { PasswordReauthenticator } from "../login/password-reauth.ts";
import { PRODUCT_PRINCIPAL_TYPES } from "../products.ts";
import { lockActiveSession, lockRecentMfaElevation, readRecentMfaState } from "./session-elevation-repository.ts";
import {
  listAccountSessions,
  lockManagingAccount,
  revokeAccountSession,
  revokeOtherAccountSessions,
  type ManagedSession,
} from "./session-management-repository.ts";
import type { SessionPrincipal } from "./session-service.ts";

/**
 * Gerenciamento das sessões da própria conta (P1.5.2.5.3, bloco D).
 *
 * Níveis:
 * - listar: N1 (sessão válida);
 * - revogar uma sessão ou todas as demais:
 *   - conta COM fator ativo: N4 (elevação MFA recente desta sessão), em qualquer ambiente;
 *   - conta SEM fator ativo: reautenticação com a senha atual (limites do login).
 *   Com MFA, a senha NÃO substitui a elevação (nem é conferida).
 *
 * Concorrência: a decisão definitiva é tomada DENTRO da transação da revogação, nunca só antes dela:
 * 1. conta travada (FOR NO KEY UPDATE): em série com outras revogações, com o cadastro de MFA e com a troca de
 *    empresa e a rotação (nenhuma sessão sucessora escapa);
 * 2. fator lido numa instrução POSTERIOR à trava (snapshot novo). Com fator: sessão atual e depois elevação
 *    válida, travadas FOR SHARE; sem elevação, recusa. Sem fator: a senha já conferida vale e a sessão atual é
 *    travada FOR SHARE (ativa até o fim);
 * 3. revogação + auditoria numa instrução. A individual alcança a sessão ativa da mesma família do alvo. A
 *    sessão atual nunca é alvo (`id <> atual` no SQL), nem a família dela na individual.
 * Fator ativado entre a senha e a trava → exige elevação. Fator desativado nesse intervalo → exige a senha,
 * que não foi conferida (recusa; o cliente repete com ela).
 */

export type SessionRevocationTarget = { kind: "one"; sessionId: string } | { kind: "others" };

export type SessionRevocationResult =
  | { ok: true; kind: "one"; outcome: "revoked" | "already_inactive" }
  | { ok: true; kind: "others"; revoked: number }
  | { ok: false; kind: "current_session" }
  | { ok: false; kind: "not_found" }
  | { ok: false; kind: "mfa_elevation_required" }
  | { ok: false; kind: "reauthentication_required"; reason: string }
  | { ok: false; kind: "rate_limited"; retryAfterMs: number }
  | { ok: false; kind: "session_inactive" }
  | { ok: false; kind: "unavailable" };

export interface SessionManagementService {
  list(session: SessionPrincipal): Promise<ManagedSession[]>;
  revoke(
    session: SessionPrincipal,
    target: SessionRevocationTarget,
    input: { password: string | null; ip: string | undefined },
  ): Promise<SessionRevocationResult>;
}

export interface SessionManagementServiceOptions {
  db: Pick<Database, "query" | "transaction">;
  passwords: PasswordReauthenticator;
  attemptKeys: AttemptKeys;
}

/** Fim da transação sem revogação (rollback). */
class RevocationAbort extends Error {
  readonly result: SessionRevocationResult;

  constructor(result: SessionRevocationResult) {
    super(result.ok ? "ok" : result.kind);
    this.result = result;
  }
}

export function createSessionManagementService(options: SessionManagementServiceOptions): SessionManagementService {
  const { db, passwords, attemptKeys } = options;
  if (!db || typeof db.transaction !== "function") throw new TypeError("createSessionManagementService exige db.");
  if (!passwords || !attemptKeys) throw new TypeError("createSessionManagementService exige passwords e attemptKeys.");

  return {
    list(session) {
      return listAccountSessions(db, {
        accountId: session.accountId,
        currentSessionId: session.sessionId,
        principalTypes: PRODUCT_PRINCIPAL_TYPES[session.product],
      });
    },

    async revoke(session, target, input) {
      const { accountId, sessionId } = session;
      if (target.kind === "one" && target.sessionId.toLowerCase() === sessionId.toLowerCase()) return { ok: false, kind: "current_session" };
      const principalTypes = PRODUCT_PRINCIPAL_TYPES[session.product];
      const ipHash = attemptKeys.auditIp(input.ip);

      // Pré-verificação (só leitura): recusa barata e escolha entre N4 e senha.
      const state = await readRecentMfaState(db, { sessionId, accountId });
      let passwordVerified = false;
      if (state.factorActive) {
        if (state.elevatedUntil === null) return { ok: false, kind: "mfa_elevation_required" };
      } else {
        if (input.password === null) return { ok: false, kind: "reauthentication_required", reason: "password_missing" };
        // Argon2id FORA da transação: nenhuma trava é mantida durante o hash.
        const verified = await passwords.verify({ accountId, password: input.password, ip: input.ip });
        if (!verified.ok) {
          if (verified.kind === "rate_limited") return { ok: false, kind: "rate_limited", retryAfterMs: verified.retryAfterMs };
          if (verified.kind === "unavailable") return { ok: false, kind: "unavailable" };
          return { ok: false, kind: "reauthentication_required", reason: verified.reason };
        }
        passwordVerified = true;
      }

      try {
        return await db.transaction(async (tx): Promise<SessionRevocationResult> => {
          // 1. conta (em série com outras revogações e com o cadastro de MFA)
          const account = await lockManagingAccount(tx, accountId);
          if (!account) throw new RevocationAbort({ ok: false, kind: "session_inactive" });
          // 2. nível exigido pelo fator lido depois da trava; travas na ordem sessão → elevação
          if (account.factorActive) {
            const elevation = await lockRecentMfaElevation(tx, { sessionId, accountId });
            if (!elevation) throw new RevocationAbort({ ok: false, kind: "mfa_elevation_required" });
          } else {
            if (!passwordVerified) throw new RevocationAbort({ ok: false, kind: "reauthentication_required", reason: "password_missing" });
            if (!(await lockActiveSession(tx, { sessionId, accountId }))) throw new RevocationAbort({ ok: false, kind: "session_inactive" });
          }
          // 3. revogação + auditoria (uma instrução)
          if (target.kind === "others") {
            const revoked = await revokeOtherAccountSessions(tx, { accountId, currentSessionId: sessionId, principalTypes, ipHash });
            return { ok: true, kind: "others", revoked };
          }
          const outcome = await revokeAccountSession(tx, {
            targetSessionId: target.sessionId,
            accountId,
            currentSessionId: sessionId,
            principalTypes,
            ipHash,
          });
          if (outcome === "not_found") throw new RevocationAbort({ ok: false, kind: "not_found" });
          if (outcome === "current_family") throw new RevocationAbort({ ok: false, kind: "current_session" });
          return { ok: true, kind: "one", outcome };
        });
      } catch (error) {
        if (error instanceof RevocationAbort) return error.result;
        throw error;
      }
    },
  };
}
