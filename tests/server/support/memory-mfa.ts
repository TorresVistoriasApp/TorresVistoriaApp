import { randomUUID } from "node:crypto";
import type { Database, DatabaseTransaction, QueryResult, QueryResultRow } from "../../../server/src/infra/database/postgres.ts";
import type {
  MfaAuditEvent,
  MfaFactorRecord,
  MfaFactorStatus,
  MfaQuery,
  MfaRepository,
} from "../../../server/src/modules/auth/mfa/mfa-repository.ts";

/**
 * Banco do MFA EM MEMÓRIA para os testes unitários do serviço (P1.5.2.3).
 *
 * Implementa o contrato `MfaRepository` com as mesmas regras de estado da migration create-iam-mfa
 * (transições, um ativo e um pendente por conta, passo que só avança, código de uso único, fator ativo
 * exigido para criar/usar código, recifragem com versão + nonce + ciphertext novos) e um relógio
 * controlado. A semântica REAL (SQL, gatilhos, travas, privilégios) é provada contra o PostgreSQL em
 * mfa-service.integration.test.ts.
 *
 * - `db.transaction`: tira uma cópia do estado e a RESTAURA se o callback lançar (rollback).
 * - Métodos que travam ou alteram dados exigem ser chamados DENTRO da transação ativa.
 * - `calls`: ordem das chamadas (para conferir a ordem de travas).
 * - `setHook`: executa antes de cada método (injeção de falhas e pausas).
 * - `setSqlHandler` (P1.5.2.5.3): responde ao SQL DIRETO de outros repositórios (desafio, sessão, elevação)
 *   na mesma conexão e transação; sem manipulador, SQL direto continua recusado. O manipulador recebe se a
 *   instrução veio da transação ativa.
 */

export interface MemoryAccount {
  id: string;
  email: string;
  status: "active" | "locked" | "disabled";
}

export interface MemoryFactor {
  id: string;
  accountId: string;
  status: MfaFactorStatus;
  ciphertext: Buffer;
  nonce: Buffer;
  keyVersion: number;
  createdAt: Date;
  pendingExpiresAt: Date;
  confirmedAt: Date | null;
  lastUsedStep: number | null;
  lastUsedAt: Date | null;
  disabledAt: Date | null;
}

export interface MemoryCode {
  id: string;
  accountId: string;
  factorId: string;
  hash: Buffer;
  keyVersion: number;
  usedAt: Date | null;
  revokedAt: Date | null;
}

export interface MemorySession {
  id: string;
  accountId: string;
  revokedAt: Date | null;
  revokedReason: string | null;
}

export interface MemoryEvent {
  accountId: string;
  event: MfaAuditEvent;
  ipHash: Buffer | null;
  sessionId: string | null;
}

interface MemoryAttempt {
  scope: "mfa_account" | "mfa_ip";
  key: string;
  windowStart: number;
  count: number;
  lastAttemptAt: number;
}

interface State {
  accounts: MemoryAccount[];
  factors: MemoryFactor[];
  codes: MemoryCode[];
  sessions: MemorySession[];
  events: MemoryEvent[];
  attempts: MemoryAttempt[];
}

export type MemoryHook = (method: keyof MfaRepository) => void | Promise<void>;

/** Resposta do teste ao SQL direto (P1.5.2.5.3). */
export type MemorySqlHandler = (text: string, values: unknown[], inTransaction: boolean) => Promise<{ rows: unknown[] }> | { rows: unknown[] };

/** Erro com SQLSTATE simulado (o que o gatilho/restrição do banco faria). */
export class SimulatedDatabaseError extends Error {
  readonly sqlState: string;

  constructor(sqlState: string) {
    super(`Erro simulado do banco (SQLSTATE ${sqlState}).`);
    this.sqlState = sqlState;
  }
}

const PENDING_WINDOW_MS = 15 * 60_000;

function cloneState(state: State): State {
  return {
    accounts: state.accounts.map((account) => ({ ...account })),
    factors: state.factors.map((factor) => ({ ...factor, ciphertext: Buffer.from(factor.ciphertext), nonce: Buffer.from(factor.nonce) })),
    codes: state.codes.map((code) => ({ ...code, hash: Buffer.from(code.hash) })),
    sessions: state.sessions.map((session) => ({ ...session })),
    events: state.events.map((event) => ({ ...event, ipHash: event.ipHash ? Buffer.from(event.ipHash) : null })),
    attempts: state.attempts.map((attempt) => ({ ...attempt })),
  };
}

const sqlNotSupported = async <Row extends QueryResultRow>(): Promise<QueryResult<Row>> => {
  throw new Error("memory-mfa: SQL direto não é suportado (use o repositório).");
};

export function createMemoryMfa(initialNowMs = Date.UTC(2026, 11, 11, 15, 0, 7)) {
  let nowMs = initialNowMs;
  const state: State = { accounts: [], factors: [], codes: [], sessions: [], events: [], attempts: [] };
  let activeTx: DatabaseTransaction | null = null;
  const calls: Array<keyof MfaRepository> = [];
  const stats = { committed: 0, rolledBack: 0 };
  let hook: MemoryHook | null = null;
  let sqlHandler: MemorySqlHandler | null = null;

  const sql = (inTransaction: boolean) =>
    async function <Row extends QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<Row>> {
      if (!sqlHandler) return sqlNotSupported<Row>();
      const result = await sqlHandler(text, values ?? [], inTransaction);
      return { rows: result.rows, rowCount: result.rows.length } as unknown as QueryResult<Row>;
    };

  const db: Pick<Database, "query" | "transaction"> = {
    query: sql(false),
    async transaction<T>(work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
      if (activeTx) throw new Error("memory-mfa: transação aninhada.");
      const snapshot = cloneState(state);
      const tx: DatabaseTransaction = { query: sql(true) };
      activeTx = tx;
      try {
        const result = await work(tx);
        stats.committed++;
        return result;
      } catch (error) {
        Object.assign(state, snapshot);
        stats.rolledBack++;
        throw error;
      } finally {
        activeTx = null;
      }
    },
  };

  const now = () => new Date(nowMs);

  async function enter(method: keyof MfaRepository, executor: MfaQuery, mode: "tx" | "any"): Promise<void> {
    if (mode === "tx" && (activeTx === null || executor !== activeTx)) throw new Error(`memory-mfa: ${method} exige a transação ativa.`);
    if (mode === "any" && executor !== db && executor !== activeTx) throw new Error(`memory-mfa: ${method} com executor desconhecido.`);
    calls.push(method);
    if (hook) await hook(method);
  }

  const toRecord = (factor: MemoryFactor): MfaFactorRecord => ({
    id: factor.id,
    accountId: factor.accountId,
    status: factor.status,
    sealed: { ciphertext: Buffer.from(factor.ciphertext), nonce: Buffer.from(factor.nonce), keyVersion: factor.keyVersion },
    createdAt: factor.createdAt,
    pendingExpiresAt: factor.pendingExpiresAt,
    confirmedAt: factor.confirmedAt,
    lastUsedStep: factor.lastUsedStep,
  });

  const usable = (code: MemoryCode) => code.usedAt === null && code.revokedAt === null;

  const repository: MfaRepository = {
    async lockAccount(tx, accountId) {
      await enter("lockAccount", tx, "tx");
      const account = state.accounts.find((item) => item.id === accountId);
      return account ? { accountId: account.id, email: account.email, status: account.status } : null;
    },

    async lockFactor(tx, accountId, status) {
      await enter("lockFactor", tx, "tx");
      const found = state.factors.filter((factor) => factor.accountId === accountId && factor.status === status);
      if (found.length > 1) throw new Error("memory-mfa: mais de um fator no mesmo status.");
      return found[0] ? toRecord(found[0]) : null;
    },

    async describeInactiveFactors(q, accountId) {
      await enter("describeInactiveFactors", q, "any");
      const mine = state.factors.filter((factor) => factor.accountId === accountId);
      const pending = mine.filter((factor) => factor.status === "pending");
      return {
        hasPending: pending.length > 0,
        pendingExpired: pending.some((factor) => nowMs > factor.pendingExpiresAt.getTime()),
        hasDisabled: mine.some((factor) => factor.status === "disabled"),
      };
    },

    async hasActiveFactor(q, accountId) {
      await enter("hasActiveFactor", q, "any");
      return state.factors.some((factor) => factor.accountId === accountId && factor.status === "active");
    },

    async databaseNowMs(q) {
      await enter("databaseNowMs", q, "any");
      return nowMs;
    },

    async disablePendingFactors(tx, accountId) {
      await enter("disablePendingFactors", tx, "tx");
      const pending = state.factors.filter((factor) => factor.accountId === accountId && factor.status === "pending");
      for (const factor of pending) Object.assign(factor, { status: "disabled", disabledAt: now() });
      return pending.length;
    },

    async countRecentAbandonedEnrollments(q, input) {
      await enter("countRecentAbandonedEnrollments", q, "any");
      const recent = state.factors.filter(
        (factor) =>
          factor.accountId === input.accountId &&
          factor.status === "disabled" &&
          factor.confirmedAt === null &&
          factor.createdAt.getTime() > nowMs - input.windowMs,
      );
      const oldest = Math.min(...recent.map((factor) => factor.createdAt.getTime()));
      return { abandoned: recent.length, retryAfterMs: recent.length === 0 ? 0 : Math.max(0, oldest + input.windowMs - nowMs) };
    },

    async insertPendingFactor(tx, input) {
      await enter("insertPendingFactor", tx, "tx");
      if (state.factors.some((factor) => factor.id === input.factorId)) throw new SimulatedDatabaseError("23505");
      if (state.factors.some((factor) => factor.accountId === input.accountId && factor.status === "pending")) {
        throw new SimulatedDatabaseError("23505");
      }
      const factor: MemoryFactor = {
        id: input.factorId,
        accountId: input.accountId,
        status: "pending",
        ciphertext: Buffer.from(input.sealed.ciphertext),
        nonce: Buffer.from(input.sealed.nonce),
        keyVersion: input.sealed.keyVersion,
        createdAt: now(),
        pendingExpiresAt: new Date(nowMs + PENDING_WINDOW_MS),
        confirmedAt: null,
        lastUsedStep: null,
        lastUsedAt: null,
        disabledAt: null,
      };
      state.factors.push(factor);
      return { createdAt: factor.createdAt, pendingExpiresAt: factor.pendingExpiresAt };
    },

    async activateFactor(tx, input) {
      await enter("activateFactor", tx, "tx");
      const factor = state.factors.find((item) => item.id === input.factorId && item.accountId === input.accountId && item.status === "pending");
      if (!factor) return null;
      // Gatilho: cadastro expirado não ativa; um ativo por conta (índice único).
      if (nowMs > factor.pendingExpiresAt.getTime()) throw new SimulatedDatabaseError("23514");
      if (state.factors.some((item) => item.accountId === input.accountId && item.status === "active")) throw new SimulatedDatabaseError("23505");
      Object.assign(factor, { status: "active", confirmedAt: now(), lastUsedStep: input.step, lastUsedAt: now() });
      return { confirmedAt: factor.confirmedAt! };
    },

    async recordTotpStep(tx, input) {
      await enter("recordTotpStep", tx, "tx");
      const factor = state.factors.find(
        (item) =>
          item.id === input.factorId &&
          item.accountId === input.accountId &&
          item.status === "active" &&
          item.lastUsedStep !== null &&
          item.lastUsedStep < input.step,
      );
      if (!factor) return false;
      Object.assign(factor, { lastUsedStep: input.step, lastUsedAt: now() });
      return true;
    },

    async insertRecoveryCodes(tx, input) {
      await enter("insertRecoveryCodes", tx, "tx");
      const factor = state.factors.find((item) => item.id === input.factorId && item.accountId === input.accountId);
      if (!factor || factor.status !== "active") throw new SimulatedDatabaseError("23514");
      for (const hash of input.hashes) {
        const duplicate = state.codes.some(
          (code) => code.accountId === input.accountId && code.keyVersion === input.keyVersion && code.hash.equals(hash),
        );
        if (duplicate) throw new SimulatedDatabaseError("23505");
        state.codes.push({
          id: randomUUID(),
          accountId: input.accountId,
          factorId: input.factorId,
          hash: Buffer.from(hash),
          keyVersion: input.keyVersion,
          usedAt: null,
          revokedAt: null,
        });
      }
      return input.hashes.length;
    },

    async consumeRecoveryCode(tx, input) {
      await enter("consumeRecoveryCode", tx, "tx");
      const matching = state.codes.filter(
        (code) =>
          code.accountId === input.accountId &&
          code.factorId === input.factorId &&
          input.lookups.some((lookup) => lookup.keyVersion === code.keyVersion && lookup.hash.equals(code.hash)),
      );
      const consumable = matching.filter(usable);
      if (consumable.length > 1) throw new Error("memory-mfa: mais de um código consumível.");
      if (consumable.length === 1) {
        // Gatilho: usar exige o fator ATIVO da mesma conta.
        const factor = state.factors.find((item) => item.id === input.factorId);
        if (factor?.status !== "active") throw new SimulatedDatabaseError("23514");
        consumable[0]!.usedAt = now();
        return { status: "consumed", codeId: consumable[0]!.id };
      }
      return { status: matching.some((code) => code.usedAt !== null) ? "already_used" : "not_found" };
    },

    async countUsableRecoveryCodes(q, input) {
      await enter("countUsableRecoveryCodes", q, "any");
      return state.codes.filter((code) => code.accountId === input.accountId && code.factorId === input.factorId && usable(code)).length;
    },

    async revokeOtherSessions(tx, input) {
      await enter("revokeOtherSessions", tx, "tx");
      const revoked = state.sessions.filter(
        (session) => session.accountId === input.accountId && session.revokedAt === null && session.id !== input.exceptSessionId,
      );
      for (const session of revoked) Object.assign(session, { revokedAt: now(), revokedReason: "mfa_changed" });
      return revoked.length;
    },

    async recordEvent(q, input) {
      await enter("recordEvent", q, "any");
      state.events.push({ accountId: input.accountId, event: input.event, ipHash: input.ipHash ? Buffer.from(input.ipHash) : null, sessionId: input.sessionId });
    },

    async recordAttemptFailure(q, input) {
      await enter("recordAttemptFailure", q, "any");
      const windowStart = Math.floor(nowMs / input.windowMs) * input.windowMs;
      const bump = (scope: MemoryAttempt["scope"], key: Buffer) => {
        const hex = key.toString("hex");
        let attempt = state.attempts.find((item) => item.scope === scope && item.key === hex && item.windowStart === windowStart);
        if (!attempt) {
          attempt = { scope, key: hex, windowStart, count: 0, lastAttemptAt: nowMs };
          state.attempts.push(attempt);
        }
        attempt.count++;
        attempt.lastAttemptAt = nowMs;
        return { scope, attemptCount: attempt.count, retryAfterMs: windowStart + input.windowMs - nowMs };
      };
      return input.ipKey ? [bump("mfa_account", input.accountKey), bump("mfa_ip", input.ipKey)] : [bump("mfa_account", input.accountKey)];
    },

    async readAttemptState(q, input) {
      await enter("readAttemptState", q, "any");
      const windowStart = Math.floor(nowMs / input.windowMs) * input.windowMs;
      const accountHex = input.accountKey.toString("hex");
      const exceeded = state.attempts.filter(
        (item) => item.scope === "mfa_account" && item.key === accountHex && item.count >= input.accountMax && item.windowStart > nowMs - input.horizonMs,
      );
      const ipHex = input.ipKey?.toString("hex") ?? null;
      const ip = ipHex === null ? undefined : state.attempts.find((item) => item.scope === "mfa_ip" && item.key === ipHex && item.windowStart === windowStart);
      return {
        exceededWindows: exceeded.length,
        lastExceededAtMs: exceeded.length === 0 ? null : Math.max(...exceeded.map((item) => item.lastAttemptAt)),
        ipFailures: ip?.count ?? 0,
        windowRetryAfterMs: windowStart + input.windowMs - nowMs,
        nowMs,
      };
    },

    async getStatus(q, accountId) {
      await enter("getStatus", q, "any");
      return state.factors
        .filter((factor) => factor.accountId === accountId && (factor.status === "active" || factor.status === "pending"))
        .map((factor) => ({
          status: factor.status as "active" | "pending",
          createdAt: factor.createdAt,
          confirmedAt: factor.confirmedAt,
          pendingExpiresAt: factor.pendingExpiresAt,
          pendingExpired: factor.status === "pending" && nowMs > factor.pendingExpiresAt.getTime(),
          recoveryCodesRemaining:
            factor.status === "active"
              ? state.codes.filter((code) => code.accountId === accountId && code.factorId === factor.id && usable(code)).length
              : null,
        }));
    },

    async lockFactorsToReencrypt(tx, input) {
      await enter("lockFactorsToReencrypt", tx, "tx");
      return state.factors
        .filter((factor) => factor.keyVersion !== input.activeVersion && !input.excludeIds.includes(factor.id))
        .sort((a, b) => a.id.localeCompare(b.id))
        .slice(0, input.limit)
        .map((factor) => ({ id: factor.id, accountId: factor.accountId, sealed: toRecord(factor).sealed }));
    },

    async updateFactorSecret(tx, input) {
      await enter("updateFactorSecret", tx, "tx");
      const factor = state.factors.find(
        (item) => item.id === input.factorId && item.accountId === input.accountId && item.keyVersion === input.previousKeyVersion,
      );
      if (!factor) return false;
      // Gatilho: versão, nonce e ciphertext novos juntos.
      if (input.sealed.keyVersion === factor.keyVersion || input.sealed.nonce.equals(factor.nonce) || input.sealed.ciphertext.equals(factor.ciphertext)) {
        throw new SimulatedDatabaseError("23514");
      }
      Object.assign(factor, {
        ciphertext: Buffer.from(input.sealed.ciphertext),
        nonce: Buffer.from(input.sealed.nonce),
        keyVersion: input.sealed.keyVersion,
      });
      return true;
    },

    async countFactorsByKeyVersion(q) {
      await enter("countFactorsByKeyVersion", q, "any");
      const counts = new Map<number, number>();
      for (const factor of state.factors) counts.set(factor.keyVersion, (counts.get(factor.keyVersion) ?? 0) + 1);
      return [...counts].sort(([a], [b]) => a - b).map(([keyVersion, factors]) => ({ keyVersion, factors }));
    },

    async countUsableRecoveryCodesByKeyVersion(q) {
      await enter("countUsableRecoveryCodesByKeyVersion", q, "any");
      const counts = new Map<number, number>();
      for (const code of state.codes.filter(usable)) counts.set(code.keyVersion, (counts.get(code.keyVersion) ?? 0) + 1);
      return [...counts].sort(([a], [b]) => a - b).map(([keyVersion, codes]) => ({ keyVersion, codes }));
    },

    async retireStalePendingFactors(tx, input) {
      await enter("retireStalePendingFactors", tx, "tx");
      const stale = state.factors
        .filter((factor) => factor.status === "pending" && factor.createdAt.getTime() < nowMs - input.retentionMs)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, input.limit);
      for (const factor of stale) Object.assign(factor, { status: "disabled", disabledAt: now() });
      return stale.length;
    },

    async deleteAbandonedFactors(tx, input) {
      await enter("deleteAbandonedFactors", tx, "tx");
      const abandoned = state.factors
        .filter((factor) => factor.status === "disabled" && factor.confirmedAt === null && factor.createdAt.getTime() < nowMs - input.retentionMs)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
        .slice(0, input.limit);
      for (const factor of abandoned) {
        // Gatilho add-mfa-factor-retention-guard: só abandonado (desativado e nunca confirmado).
        if (factor.status !== "disabled" || factor.confirmedAt !== null) throw new SimulatedDatabaseError("23514");
      }
      state.factors = state.factors.filter((factor) => !abandoned.includes(factor));
      return abandoned.length;
    },
  };

  return {
    db,
    repository,
    state,
    calls,
    stats,
    clock: {
      now: () => nowMs,
      set: (value: number) => {
        nowMs = value;
      },
      advance: (ms: number) => {
        nowMs += ms;
      },
    },
    setHook(next: MemoryHook | null) {
      hook = next;
    },
    setSqlHandler(next: MemorySqlHandler | null) {
      sqlHandler = next;
    },
    addAccount(input: Partial<Omit<MemoryAccount, "id">> = {}): string {
      const id = randomUUID();
      state.accounts.push({ id, email: input.email ?? `conta-${id.slice(0, 8)}@exemplo.test`, status: input.status ?? "active" });
      return id;
    },
    /**
     * Simula a RECUPERAÇÃO ADMINISTRATIVA (P1.5.2.7, ainda não implementada): desativa o fator ativo e revoga
     * os códigos utilizáveis, como o procedimento autorizado fará. O serviço não tem esse caminho.
     */
    administrativeDisable(accountId: string): void {
      const factor = state.factors.find((item) => item.accountId === accountId && item.status === "active");
      if (!factor) throw new Error("memory-mfa: sem fator ativo para desativar.");
      Object.assign(factor, { status: "disabled", disabledAt: now() });
      for (const code of state.codes.filter((item) => item.factorId === factor.id && usable(item))) code.revokedAt = now();
    },
    addSession(accountId: string): string {
      const id = randomUUID();
      state.sessions.push({ id, accountId, revokedAt: null, revokedReason: null });
      return id;
    },
    factorsOf: (accountId: string) => state.factors.filter((factor) => factor.accountId === accountId),
    codesOf: (accountId: string) => state.codes.filter((code) => code.accountId === accountId),
    eventsOf: (accountId: string) => state.events.filter((event) => event.accountId === accountId).map((event) => event.event),
  };
}

export type MemoryMfa = ReturnType<typeof createMemoryMfa>;
