import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Secret } from "../../server/src/config/secret.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { DELETE_EXPIRED_CHALLENGES_SQL } from "../../server/src/modules/auth/mfa/mfa-challenge-repository.ts";
import { ACTIVATE_FACTOR_SQL, LOCK_MFA_ACCOUNT_SQL } from "../../server/src/modules/auth/mfa/mfa-repository.ts";
import { switchActiveTenant } from "../../server/src/modules/auth/session/active-tenant-repository.ts";
import { authorizeRecentMfa, confirmRecentMfa, createRecentMfaService } from "../../server/src/modules/auth/session/recent-mfa.ts";
import {
  insertMfaElevation,
  lockActiveSession,
  lockElevationOfLockedSession,
  lockRecentMfaElevation,
  MFA_ELEVATION_TTL_MS,
  readRecentMfaState,
} from "../../server/src/modules/auth/session/session-elevation-repository.ts";
import {
  listAccountSessions,
  lockManagingAccount,
  revokeAccountSession,
  revokeOtherAccountSessions,
} from "../../server/src/modules/auth/session/session-management-repository.ts";
import { createSessionManagementService, type SessionRevocationTarget } from "../../server/src/modules/auth/session/session-management-service.ts";
import { rotateSession } from "../../server/src/modules/auth/session/session-repository.ts";
import type { SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { describeBootstrapRevocationProof } from "./support/bootstrap-revocation-proof-cases.ts";
import { describeBootstrapRevocationService } from "./support/bootstrap-revocation-service-cases.ts";
import { describeMfaOperationProofs } from "./support/mfa-operation-proofs-cases.ts";
import { ageChallenges, newAccount, newSession, openSessionDbHarness, sqlState, waitForLockWaiters, withOwnerClient, type SessionDbHarness } from "./support/session-db.ts";
import { resolveTestDatabaseUrl } from "./support/test-database.ts";

/**
 * P1.5.2.5.2/P1.5.2.5.3 — elevação MFA (iam.session_mfa_elevations), a prova vinculada a ela e a prova gravada na sessão
 * nascida do login com MFA (iam.sessions.mfa_*), no PostgreSQL REAL, só em
 * bancos TEMPORÁRIOS `torres_selvtest_<aleatório>` (nunca torres_dev), removidos ao final.
 *
 * As escritas da API (passo TOTP, código de recuperação, desafio de login, sessão e elevação) são feitas
 * com o PAPEL DE EXECUÇÃO (`-c role=torres_runtime`), pelos mesmos caminhos que os gatilhos aceitam; o dono
 * só prepara contas e fatores e prova que as regras valem também para ele. Concorrência com duas conexões do
 * papel de execução, de forma determinística (uma transação aberta segura a trava; a outra comprovadamente
 * espera, pg_stat_activity).
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const TAG = "selv";

/** Validade efetiva de uma elevação (o que a API da P1.5.2.5.3 vai consultar): elevação E sessão ativas. */
const ACTIVE_ELEVATION_SQL = `SELECT e.id
  FROM iam.session_mfa_elevations e
  JOIN iam.sessions s ON s.id = e.session_id AND s.account_id = e.account_id
 WHERE e.session_id = $1 AND e.account_id = $2
   AND e.revoked_at IS NULL AND e.expires_at > clock_timestamp()
   AND s.revoked_at IS NULL AND s.idle_expires_at > clock_timestamp() AND s.absolute_expires_at > clock_timestamp()`;

const INSERT_SQL = `INSERT INTO iam.session_mfa_elevations
    (session_id, account_id, source, expires_at, factor_id, totp_step, recovery_code_id, login_challenge_id)
  VALUES ($1, $2, $3, now() + make_interval(secs => $4), $5, $6, $7, $8)
  RETURNING id, created_at, expires_at, revoked_at, source`;

type Client = SessionDbHarness["runtime"];

interface Proof {
  source: "totp" | "recovery_code" | "login";
  factorId: string;
  totpStep?: string | null;
  recoveryCodeId?: string | null;
  challengeId?: string | null;
}

describe.skipIf(resolution.status === "absent")("elevação MFA e prova vinculada no PostgreSQL (integração, papel de execução)", () => {
  let h: SessionDbHarness;

  beforeAll(async () => {
    h = await openSessionDbHarness(resolution, "selv");
  });

  afterAll(async () => {
    await h?.close();
  });

  // --- Cenários -------------------------------------------------------------------------------------------

  const factorOf = async (accountId: string) =>
    (await h.owner.query<{ id: string }>("SELECT id FROM iam.mfa_totp_factors WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1", [accountId])).rows[0]?.id ??
    randomUUID();

  const fixture = async (factor: "active" | "pending" | "disabled" | "none" = "active") => {
    const accountId = await newAccount(h.owner, { factor, tag: TAG });
    const sessionId = await newSession(h.owner, accountId);
    return { accountId, sessionId, factorId: await factorOf(accountId) };
  };

  /** Prova TOTP: o papel de execução AVANÇA o passo (o gatilho do fator carimba last_used_at). */
  const recordStep = async (accountId: string, client: Client = h.runtime) =>
    (
      await client.query<{ step: string }>(
        "UPDATE iam.mfa_totp_factors SET last_used_step = last_used_step + 1 WHERE account_id = $1 AND status = 'active' RETURNING last_used_step::text AS step",
        [accountId],
      )
    ).rows[0]!.step;

  /** Prova por código de recuperação: o papel de execução cria e CONSOME um código (used_at pelo gatilho). */
  const newRecoveryCode = async (accountId: string, factorId: string, consume = true, client: Client = h.runtime) => {
    const id = (
      await client.query<{ id: string }>(
        "INSERT INTO iam.mfa_recovery_codes (account_id, factor_id, code_hash, key_version) VALUES ($1, $2, $3, 1) RETURNING id",
        [accountId, factorId, randomBytes(32)],
      )
    ).rows[0]!.id;
    if (consume) await client.query("UPDATE iam.mfa_recovery_codes SET used_at = now() WHERE id = $1", [id]);
    return id;
  };

  /** Desafio de login da conta, emitido e (por padrão) consumido pelo papel de execução. */
  const newLoginChallenge = async (accountId: string, consume = true) => {
    const id = (
      await h.runtime.query<{ id: string }>("INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash) VALUES ($1, 'login', $2) RETURNING id", [
        accountId,
        randomBytes(32),
      ])
    ).rows[0]!.id;
    if (consume) await h.runtime.query("UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [id]);
    return id;
  };

  /** Sessão com mfa_verified_at SEM prova (o que a rotação e a troca de empresa produzem: copiam só o carimbo). */
  const newVerifiedSessionWithoutProof = async (accountId: string) =>
    (
      await h.runtime.query<{ id: string }>(
        `INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at, mfa_verified_at)
         VALUES ($1, $2, 'PLATFORM_ADMIN', now() + interval '30 minutes', now() + interval '12 hours', now()) RETURNING id`,
        [accountId, randomBytes(32)],
      )
    ).rows[0]!.id;

  const INSERT_LOGIN_SESSION_SQL = `INSERT INTO iam.sessions
      (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at, mfa_verified_at,
       mfa_challenge_id, mfa_factor_id, mfa_totp_step, mfa_recovery_code_id)
    VALUES ($1, $2, 'PLATFORM_ADMIN', now() + interval '30 minutes', now() + interval '12 hours', CASE WHEN $3::boolean THEN now() END, $4, $5, $6, $7)
    RETURNING id`;

  interface LoginSession {
    sessionId: string;
    challengeId: string;
    factorId: string;
    totpStep: string | null;
    recoveryCodeId: string | null;
  }

  /**
   * Login com MFA como o serviço faz: NUMA transação do papel de execução, grava a prova (avança o passo TOTP
   * ou consome um código de recuperação) e cria a sessão com a prova, o que CONSOME o desafio (gatilho).
   * `elevate` cria também a elevação de login na mesma transação.
   */
  const loginSession = async (
    accountId: string,
    factorId: string,
    kind: "totp" | "recovery_code" = "totp",
    options: { client?: Client; challengeId?: string; elevate?: boolean } = {},
  ): Promise<LoginSession> => {
    const client = options.client ?? h.runtime;
    const challengeId = options.challengeId ?? (await newLoginChallenge(accountId, false));
    await client.query("BEGIN");
    try {
      let totpStep: string | null = null;
      let recoveryCodeId: string | null = null;
      if (kind === "totp") totpStep = await recordStep(accountId, client);
      else recoveryCodeId = await newRecoveryCode(accountId, factorId, true, client);
      const sessionId = (await client.query<{ id: string }>(INSERT_LOGIN_SESSION_SQL, [accountId, randomBytes(32), true, challengeId, factorId, totpStep, recoveryCodeId]))
        .rows[0]!.id;
      if (options.elevate) {
        await insertElevation(client, sessionId, accountId, { source: "login", factorId, challengeId, totpStep, recoveryCodeId });
      }
      await client.query("COMMIT");
      return { sessionId, challengeId, factorId, totpStep, recoveryCodeId };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  };

  /** Elevação de login com a MESMA prova gravada na sessão. */
  const loginProof = (login: LoginSession): Proof => ({
    source: "login",
    factorId: login.factorId,
    challengeId: login.challengeId,
    totpStep: login.totpStep,
    recoveryCodeId: login.recoveryCodeId,
  });

  /** SQLSTATE de um bloco numa transação do papel de execução (desfeita se falhar). */
  const txState = async (client: Client, work: (c: Client) => Promise<unknown>): Promise<string> => {
    await client.query("BEGIN");
    try {
      await work(client);
      await client.query("COMMIT");
      return "ok";
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      return (error as { code?: string }).code ?? "erro";
    }
  };

  const totpProof = async (accountId: string, factorId: string): Promise<Proof> => ({ source: "totp", factorId, totpStep: await recordStep(accountId) });

  const insertElevation = (client: Client, sessionId: string, accountId: string, proof: Proof, seconds = 600) =>
    client.query<{ id: string; created_at: Date; expires_at: Date; revoked_at: Date | null; source: string }>(INSERT_SQL, [
      sessionId,
      accountId,
      proof.source,
      seconds,
      proof.factorId,
      proof.totpStep ?? null,
      proof.recoveryCodeId ?? null,
      proof.challengeId ?? null,
    ]);
  const elevationState = (sessionId: string, accountId: string, proof: Proof, seconds = 600, client: Client = h.runtime) =>
    sqlState(client, INSERT_SQL, [sessionId, accountId, proof.source, seconds, proof.factorId, proof.totpStep ?? null, proof.recoveryCodeId ?? null, proof.challengeId ?? null]);
  /** Elevação TOTP com prova nova (o caso comum dos testes de estrutura). */
  const elevate = async (client: Client, sessionId: string, accountId: string, factorId: string, seconds = 600) =>
    (await insertElevation(client, sessionId, accountId, await totpProof(accountId, factorId), seconds)).rows[0]!;

  const active = async (sessionId: string, accountId: string) => (await h.owner.query(ACTIVE_ELEVATION_SQL, [sessionId, accountId])).rowCount;
  const row = async (id: string) =>
    (await h.owner.query<{ revoked_at: Date | null; created_at: Date; expires_at: Date }>("SELECT revoked_at, created_at, expires_at FROM iam.session_mfa_elevations WHERE id = $1", [id]))
      .rows[0]!;
  const dbNowMs = async () => Number((await h.owner.query<{ ms: number }>("SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS ms")).rows[0]!.ms);
  /**
   * Elevações que usam a prova `value` (coluna da lista fechada) DESTA conta e DESTE fator. Os passos TOTP se
   * repetem entre contas (todo fator de teste começa no passo 1): sem o filtro, a contagem misturaria contas.
   */
  const countFor = async (accountId: string, factorId: string, column: "totp_step" | "recovery_code_id" | "login_challenge_id", value: string) =>
    (
      await h.owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM iam.session_mfa_elevations WHERE account_id = $1 AND factor_id = $2 AND ${column} = $3`,
        [accountId, factorId, value],
      )
    ).rows[0]!.n;

  // --- Estrutura da elevação ------------------------------------------------------------------------------

  it("1. sessão ativa da mesma conta com prova: o papel de execução cria; created_at pelo relógio do banco; as três fontes valem", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const before = await dbNowMs();
    const created = await elevate(h.runtime, sessionId, accountId, factorId);
    expect(created.revoked_at).toBeNull();
    expect(created.created_at.getTime()).toBeGreaterThanOrEqual(before - 1_000);
    expect(created.created_at.getTime()).toBeLessThanOrEqual((await dbNowMs()) + 1_000);
    expect(created.expires_at.getTime() - created.created_at.getTime()).toBeLessThanOrEqual(600_000);
    expect(await active(sessionId, accountId)).toBe(1);
    expect(await elevationState(sessionId, accountId, { source: "recovery_code", factorId, recoveryCodeId: await newRecoveryCode(accountId, factorId) })).toBe("ok");
    const login = await loginSession(accountId, factorId);
    expect(await elevationState(login.sessionId, accountId, loginProof(login))).toBe("ok");
    expect(await elevationState(sessionId, accountId, { source: "senha" as "totp", factorId, totpStep: await recordStep(accountId) })).toBe("23514");
    const step = await recordStep(accountId);
    const forced = await h.owner.query<{ created_at: Date }>(
      "INSERT INTO iam.session_mfa_elevations (session_id, account_id, source, created_at, expires_at, factor_id, totp_step) VALUES ($1, $2, 'totp', '2000-01-01', now() + interval '10 minutes', $3, $4) RETURNING created_at",
      [sessionId, accountId, factorId, step],
    );
    expect(forced.rows[0]!.created_at.getFullYear()).toBeGreaterThan(2020);
  });

  it("2. sessão inexistente → 23514 (nada é gravado)", async () => {
    const { accountId, factorId } = await fixture();
    expect(await elevationState(randomUUID(), accountId, await totpProof(accountId, factorId))).toBe("23514");
  });

  it("3. sessão revogada, expirada por inatividade ou de conta desativada → 23514", async () => {
    const revoked = await fixture();
    await h.runtime.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1", [revoked.sessionId]);
    expect(await elevationState(revoked.sessionId, revoked.accountId, await totpProof(revoked.accountId, revoked.factorId))).toBe("23514");

    const idle = await fixture();
    await h.owner.query("UPDATE iam.sessions SET idle_expires_at = now() - interval '1 minute' WHERE id = $1", [idle.sessionId]);
    expect(await elevationState(idle.sessionId, idle.accountId, await totpProof(idle.accountId, idle.factorId))).toBe("23514");

    const disabled = await fixture();
    const proof = await totpProof(disabled.accountId, disabled.factorId);
    await h.owner.query("UPDATE iam.accounts SET status = 'disabled' WHERE id = $1", [disabled.accountId]);
    expect(await elevationState(disabled.sessionId, disabled.accountId, proof)).toBe("23514");
  });

  it("4. conta divergente (sessão de A com conta e prova de B) → 23514, também para o dono", async () => {
    const a = await fixture();
    const b = await fixture();
    expect(await elevationState(a.sessionId, b.accountId, await totpProof(b.accountId, b.factorId))).toBe("23514");
    expect(await elevationState(a.sessionId, b.accountId, await totpProof(b.accountId, b.factorId), 600, h.owner)).toBe("23514");
    expect(await active(a.sessionId, b.accountId)).toBe(0);
  });

  it("5. sem fator TOTP ativo (nenhum, pendente ou desativado) → 23514", async () => {
    for (const factor of ["none", "pending", "disabled"] as const) {
      const f = await fixture(factor);
      expect(await elevationState(f.sessionId, f.accountId, { source: "totp", factorId: f.factorId, totpStep: "1" }), factor).toBe("23514");
    }
  });

  it("6. prazo acima de 15 minutos ou não posterior à criação → 23514; 15 minutos exatos a partir do início da transação → aceito", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const proof = await totpProof(accountId, factorId);
    expect(await elevationState(sessionId, accountId, proof, 15 * 60 + 60)).toBe("23514");
    expect(await elevationState(sessionId, accountId, proof, -60)).toBe("23514");
    expect(await elevationState(sessionId, accountId, proof, 0)).toBe("23514");
    expect(await elevationState(sessionId, accountId, proof, 15 * 60)).toBe("ok");
  });

  it("7. imutável: sessão, conta, fonte, criação, prazo e prova não mudam (dono → 23514; papel de execução → 42501)", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const other = await fixture();
    const id = (await elevate(h.runtime, sessionId, accountId, factorId)).id;
    const owner = (set: string, values: unknown[] = []) => sqlState(h.owner, `UPDATE iam.session_mfa_elevations SET ${set} WHERE id = $1`, [id, ...values]);
    expect(await owner("expires_at = expires_at + interval '1 minute'")).toBe("23514");
    expect(await owner("expires_at = expires_at - interval '1 minute'")).toBe("23514");
    expect(await owner("source = 'login'")).toBe("23514");
    expect(await owner("created_at = created_at - interval '1 minute'")).toBe("23514");
    expect(await owner("session_id = $2, account_id = $3", [other.sessionId, other.accountId])).toBe("23514");
    expect(await owner("totp_step = totp_step + 1")).toBe("23514");
    for (const column of ["expires_at = now()", "source = 'login'", "session_id = session_id", "created_at = now()", "totp_step = totp_step", "factor_id = factor_id"]) {
      expect(await sqlState(h.runtime, `UPDATE iam.session_mfa_elevations SET ${column} WHERE id = $1`, [id]), column).toBe("42501");
    }
  });

  it("8–9. revogação uma única vez, pelo relógio do banco; revogada não volta a valer nem é reaproveitada", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const id = (await elevate(h.runtime, sessionId, accountId, factorId)).id;
    expect(await sqlState(h.runtime, "UPDATE iam.session_mfa_elevations SET revoked_at = '2000-01-01' WHERE id = $1", [id])).toBe("ok");
    const revoked = await row(id);
    expect(revoked.revoked_at!.getTime()).toBeGreaterThanOrEqual(revoked.created_at.getTime());
    expect(await sqlState(h.runtime, "UPDATE iam.session_mfa_elevations SET revoked_at = now() WHERE id = $1", [id])).toBe("23514");
    expect(await sqlState(h.owner, "UPDATE iam.session_mfa_elevations SET revoked_at = NULL WHERE id = $1", [id])).toBe("23514");
    expect(await sqlState(h.owner, "UPDATE iam.session_mfa_elevations SET revoked_at = revoked_at + interval '1 second' WHERE id = $1", [id])).toBe("23514");
    expect(await active(sessionId, accountId)).toBe(0);
    const step = await recordStep(accountId);
    expect(
      await sqlState(
        h.owner,
        "INSERT INTO iam.session_mfa_elevations (session_id, account_id, source, expires_at, revoked_at, factor_id, totp_step) VALUES ($1, $2, 'totp', now() + interval '5 minutes', now(), $3, $4)",
        [sessionId, accountId, factorId, step],
      ),
    ).toBe("23514");
  });

  it("10. revogar a sessão (logout, troca de empresa, rotação) revoga as elevações abertas na mesma instrução; nova elevação é recusada", async () => {
    for (const reason of ["logout", "tenant_changed", "rotated"]) {
      const { accountId, sessionId, factorId } = await fixture();
      const ids = [
        (await elevate(h.runtime, sessionId, accountId, factorId)).id,
        (await insertElevation(h.runtime, sessionId, accountId, { source: "recovery_code", factorId, recoveryCodeId: await newRecoveryCode(accountId, factorId) })).rows[0]!.id,
      ];
      expect(await active(sessionId, accountId)).toBe(2);
      await h.runtime.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = $2 WHERE id = $1", [sessionId, reason]);
      for (const id of ids) expect((await row(id)).revoked_at, reason).not.toBeNull();
      expect(await active(sessionId, accountId)).toBe(0);
      expect(await elevationState(sessionId, accountId, await totpProof(accountId, factorId))).toBe("23514");
    }
  });

  it("10b. sessão expirada por inatividade com elevação ainda no prazo: a elevação não vale (validade exige a sessão ativa)", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    await elevate(h.runtime, sessionId, accountId, factorId);
    await h.owner.query("UPDATE iam.sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1", [sessionId]);
    expect(await active(sessionId, accountId)).toBe(0);
  });

  it("10c. a elevação expira pelo prazo e não é renovada pelo uso (toque da sessão não altera expires_at)", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const created = await elevate(h.runtime, sessionId, accountId, factorId, 1);
    await h.runtime.query("UPDATE iam.sessions SET last_seen_at = now(), idle_expires_at = LEAST(now() + interval '30 minutes', absolute_expires_at) WHERE id = $1", [sessionId]);
    expect((await row(created.id)).expires_at.getTime()).toBe(created.expires_at.getTime());
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    expect(await active(sessionId, accountId)).toBe(0);
  });

  it("11. isolamento: a elevação de A não aparece para B; excluir a conta leva sessões, elevações e provas juntas", async () => {
    const a = await fixture();
    const b = await fixture();
    await elevate(h.runtime, a.sessionId, a.accountId, a.factorId);
    await insertElevation(h.runtime, a.sessionId, a.accountId, { source: "recovery_code", factorId: a.factorId, recoveryCodeId: await newRecoveryCode(a.accountId, a.factorId) });
    await loginSession(a.accountId, a.factorId, "totp", { elevate: true });
    await loginSession(a.accountId, a.factorId, "recovery_code", { elevate: true });
    expect(await active(a.sessionId, a.accountId)).toBe(2);
    expect(await active(a.sessionId, b.accountId)).toBe(0);
    expect(await active(b.sessionId, b.accountId)).toBe(0);
    expect(await sqlState(h.owner, "DELETE FROM iam.accounts WHERE id = $1", [a.accountId])).toBe("ok");
    for (const table of ["iam.session_mfa_elevations", "iam.sessions", "iam.mfa_challenges", "iam.mfa_recovery_codes", "iam.mfa_totp_factors"]) {
      expect((await h.owner.query(`SELECT 1 FROM ${table} WHERE account_id = $1`, [a.accountId])).rowCount, table).toBe(0);
    }
  });

  it("12. privilégios efetivos: SELECT; INSERT só nas colunas da elevação e da prova; UPDATE só de revoked_at; sem DELETE; torres_app só por herança", async () => {
    const priv = async (text: string) => (await h.owner.query<{ ok: boolean }>(`SELECT ${text} AS ok`)).rows[0]!.ok;
    const table = "'iam.session_mfa_elevations'";
    for (const role of ["torres_runtime", "torres_app"]) {
      expect(await priv(`has_table_privilege('${role}', ${table}, 'SELECT')`), role).toBe(true);
      for (const column of ["session_id", "account_id", "source", "expires_at", "factor_id", "totp_step", "recovery_code_id", "login_challenge_id"]) {
        expect(await priv(`has_column_privilege('${role}', ${table}, '${column}', 'INSERT')`), `${role} INSERT ${column}`).toBe(true);
      }
      for (const column of ["id", "created_at", "revoked_at"]) {
        expect(await priv(`has_column_privilege('${role}', ${table}, '${column}', 'INSERT')`), `${role} INSERT ${column}`).toBe(false);
      }
      expect(await priv(`has_column_privilege('${role}', ${table}, 'revoked_at', 'UPDATE')`), role).toBe(true);
      for (const column of ["id", "session_id", "account_id", "source", "created_at", "expires_at", "factor_id", "totp_step", "recovery_code_id", "login_challenge_id"]) {
        expect(await priv(`has_column_privilege('${role}', ${table}, '${column}', 'UPDATE')`), `${role} UPDATE ${column}`).toBe(false);
      }
      for (const mode of ["DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        expect(await priv(`has_table_privilege('${role}', ${table}, '${mode}')`), `${role} ${mode}`).toBe(false);
      }
      // Nada novo nas tabelas das provas (as chaves únicas compostas não concedem nada).
      expect(await priv(`has_table_privilege('${role}', 'iam.mfa_recovery_codes', 'DELETE')`), role).toBe(false);
      expect(await priv(`has_table_privilege('${role}', 'iam.mfa_challenges', 'DELETE')`), role).toBe(false);
    }
    const direct = await h.owner.query<{ grantee: string }>(
      `SELECT DISTINCT r.rolname AS grantee FROM pg_class c, aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'iam.session_mfa_elevations'::regclass AND r.rolname <> current_user`,
    );
    expect(direct.rows.map((r) => r.grantee)).toEqual(["torres_runtime"]);
    const { accountId, sessionId, factorId } = await fixture();
    await elevate(h.runtime, sessionId, accountId, factorId);
    expect(await sqlState(h.runtime, "DELETE FROM iam.session_mfa_elevations WHERE session_id = $1", [sessionId])).toBe("42501");
    expect(await sqlState(h.runtime, "TRUNCATE iam.session_mfa_elevations")).toBe("42501");
  });

  // --- Prova vinculada ------------------------------------------------------------------------------------

  it("P1. TOTP diferente do último passo gravado (anterior ou futuro) → 23514", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const step = BigInt(await recordStep(accountId));
    for (const other of [step - 1n, step + 1n]) {
      expect(await elevationState(sessionId, accountId, { source: "totp", factorId, totpStep: other.toString() })).toBe("23514");
    }
    expect(await elevationState(sessionId, accountId, { source: "totp", factorId, totpStep: step.toString() })).toBe("ok");
  });

  it("P2. TOTP de outra conta: fator e passo de B numa elevação de A → 23514", async () => {
    const a = await fixture();
    const b = await fixture();
    const proofB = await totpProof(b.accountId, b.factorId);
    expect(await elevationState(a.sessionId, a.accountId, proofB)).toBe("23514");
    expect(await elevationState(a.sessionId, a.accountId, { ...proofB, factorId: a.factorId })).toBe("23514"); // passo de B, fator de A
  });

  it("P3. o passo TOTP do login não gera outra elevação (23505); passo gravado fora da transação do login não serve para a sessão (23514)", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const login = await loginSession(accountId, factorId, "totp", { elevate: true });
    expect(await elevationState(sessionId, accountId, { source: "totp", factorId, totpStep: login.totpStep })).toBe("23505");
    expect(await countFor(accountId, factorId, "totp_step", login.totpStep!)).toBe(1);
    // Passo gravado ANTES da transação da sessão (ex.: elevação 'totp' anterior): a sessão de login o recusa.
    const step = await recordStep(accountId);
    expect(await elevationState(sessionId, accountId, { source: "totp", factorId, totpStep: step })).toBe("ok");
    const challengeId = await newLoginChallenge(accountId, false);
    expect(
      await txState(h.runtime, (c) => c.query(INSERT_LOGIN_SESSION_SQL, [accountId, randomBytes(32), true, challengeId, factorId, step, null])),
    ).toBe("23514");
  });

  it("P4. código de recuperação não consumido, revogado, de outro fator ou de outra conta → 23514; reutilização → 23505 (elevação) ou 23514 (sessão)", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const unused = await newRecoveryCode(accountId, factorId, false);
    expect(await elevationState(sessionId, accountId, { source: "recovery_code", factorId, recoveryCodeId: unused })).toBe("23514");
    const revoked = await newRecoveryCode(accountId, factorId, false);
    await h.owner.query("UPDATE iam.mfa_recovery_codes SET revoked_at = now() WHERE id = $1", [revoked]);
    expect(await elevationState(sessionId, accountId, { source: "recovery_code", factorId, recoveryCodeId: revoked })).toBe("23514");
    const other = await fixture();
    const foreign = await newRecoveryCode(other.accountId, other.factorId);
    expect(await elevationState(sessionId, accountId, { source: "recovery_code", factorId, recoveryCodeId: foreign })).toBe("23514");

    const used = await newRecoveryCode(accountId, factorId);
    expect(await elevationState(sessionId, accountId, { source: "recovery_code", factorId, recoveryCodeId: used })).toBe("ok");
    expect(await elevationState(sessionId, accountId, { source: "recovery_code", factorId, recoveryCodeId: used })).toBe("23505");
    // Nem como prova de uma sessão de login (usado fora da transação do login).
    const challengeId = await newLoginChallenge(accountId, false);
    expect(
      await txState(h.runtime, (c) => c.query(INSERT_LOGIN_SESSION_SQL, [accountId, randomBytes(32), true, challengeId, factorId, null, used])),
    ).toBe("23514");
    expect(await countFor(accountId, factorId, "recovery_code_id", used)).toBe(1);
  });

  it("P5. elevação de login: a prova da sessão vale uma vez enquanto o passo é o último; prova DIFERENTE da sessão, sessão sem prova ou passo já superado → 23514", async () => {
    const { accountId, factorId } = await fixture();

    // (1) Prova certa, criada enquanto o passo da sessão ainda é o último gravado no fator: vale uma vez.
    const first = await loginSession(accountId, factorId, "totp");
    expect(await elevationState(first.sessionId, accountId, loginProof(first))).toBe("ok");
    expect(await elevationState(first.sessionId, accountId, loginProof(first))).toBe("23505");

    // (2) Outra sessão de login; provas DIFERENTES da gravada nela são recusadas pela igualdade com a sessão.
    const second = await loginSession(accountId, factorId, "totp");
    const otherStep = await recordStep(accountId); // passo novo, que passa na regra genérica (é o último)...
    expect(await elevationState(second.sessionId, accountId, { ...loginProof(second), totpStep: otherStep })).toBe("23514"); // ...mas não é o da sessão
    const code = await newRecoveryCode(accountId, factorId);
    expect(await elevationState(second.sessionId, accountId, { ...loginProof(second), totpStep: null, recoveryCodeId: code })).toBe("23514");

    // (3) A regra genérica do TOTP continua valendo na fonte login: com o passo da sessão já superado pelo
    //     passo novo, nem a prova certa da sessão gera elevação (falha fechada).
    expect(await elevationState(second.sessionId, accountId, loginProof(second))).toBe("23514");

    // (4) Sessão com mfa_verified_at mas sem prova (como as sucessoras de rotação): não gera elevação de login.
    const bare = await newVerifiedSessionWithoutProof(accountId);
    expect(await elevationState(bare, accountId, loginProof(second))).toBe("23514");
  });

  it("P6. campos da prova coerentes com a fonte (CHECK): ausentes, sobrando ou login com duas provas → 23514", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const login = await loginSession(accountId, factorId, "totp");
    const step = await recordStep(accountId);
    const code = await newRecoveryCode(accountId, factorId);
    for (const proof of [
      { source: "totp", factorId },
      { source: "totp", factorId, totpStep: step, recoveryCodeId: code },
      { source: "recovery_code", factorId },
      { source: "recovery_code", factorId, recoveryCodeId: code, totpStep: step },
      { source: "login", factorId, challengeId: login.challengeId },
      { source: "login", factorId, challengeId: login.challengeId, totpStep: login.totpStep, recoveryCodeId: code },
      { source: "login", factorId, totpStep: login.totpStep },
    ] as Proof[]) {
      expect(await elevationState(login.sessionId, accountId, proof), JSON.stringify(Object.keys(proof))).toBe("23514");
    }
    expect(await elevationState(sessionId, accountId, { source: "totp", factorId, totpStep: step })).toBe("ok");
  });

  it(
    "P7. provas antigas (mais de 30 s): passo TOTP, código de recuperação e desafio do login → 23514",
    async () => {
      const { accountId, sessionId, factorId } = await fixture();
      const login = await loginSession(accountId, factorId, "recovery_code");
      const step = await recordStep(accountId);
      const code = await newRecoveryCode(accountId, factorId);
      await new Promise((resolve) => setTimeout(resolve, 31_000));
      expect(await elevationState(sessionId, accountId, { source: "totp", factorId, totpStep: step })).toBe("23514");
      expect(await elevationState(sessionId, accountId, { source: "recovery_code", factorId, recoveryCodeId: code })).toBe("23514");
      expect(await elevationState(login.sessionId, accountId, loginProof(login))).toBe("23514");
    },
    60_000,
  );

  it("P8. limpeza de desafios expirados preserva o desafio que é prova de uma sessão e de uma elevação (sem 23503) e remove os demais", async () => {
    const { accountId, factorId } = await fixture();
    const nearlyExpired = async () =>
      (
        await h.owner.query<{ id: string }>(
          "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, created_at, expires_at) VALUES ($1, 'login', $2, now() - interval '299 seconds', now() + interval '1 second') RETURNING id",
          [accountId, randomBytes(32)],
        )
      ).rows[0]!.id;
    const proofChallenge = await nearlyExpired();
    const loose = await nearlyExpired();
    await loginSession(accountId, factorId, "totp", { challengeId: proofChallenge, elevate: true });
    await ageChallenges(h.owner, [proofChallenge, loose]);
    await h.owner.query("BEGIN");
    let ids: string[];
    try {
      ids = (await h.owner.query<{ id: string }>(DELETE_EXPIRED_CHALLENGES_SQL, [48 * 3_600_000, 100])).rows.map((r) => r.id);
      await h.owner.query("COMMIT"); // as FKs da prova são verificadas aqui: nada referenciado foi apagado
    } catch (error) {
      await h.owner.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    expect(ids).toContain(loose);
    expect(ids).not.toContain(proofChallenge);
    expect((await h.owner.query("SELECT 1 FROM iam.mfa_challenges WHERE id = $1", [proofChallenge])).rowCount).toBe(1);
  });

  // --- Prova gravada na sessão nascida do login (C2) -------------------------------------------------------

  it("S1. sessão convencional: campos da prova nulos; sucessora de rotação/troca de empresa: mfa_verified_at sem prova (aceita)", async () => {
    const { accountId, sessionId } = await fixture();
    const row = await h.owner.query<Record<string, unknown>>(
      "SELECT mfa_verified_at, mfa_challenge_id, mfa_factor_id, mfa_totp_step, mfa_recovery_code_id FROM iam.sessions WHERE id = $1",
      [sessionId],
    );
    expect(row.rows[0]).toEqual({ mfa_verified_at: null, mfa_challenge_id: null, mfa_factor_id: null, mfa_totp_step: null, mfa_recovery_code_id: null });
    expect(await newVerifiedSessionWithoutProof(accountId)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("S2–S3. sessão de login com TOTP e com código de recuperação: prova gravada, desafio CONSUMIDO pela criação, elevação de login com a mesma prova", async () => {
    const { accountId, factorId } = await fixture();
    for (const kind of ["totp", "recovery_code"] as const) {
      const login = await loginSession(accountId, factorId, kind);
      const stored = await h.owner.query<{ mfa_verified_at: Date | null; mfa_factor_id: string; mfa_totp_step: string | null; mfa_recovery_code_id: string | null; consumed_at: Date | null }>(
        `SELECT s.mfa_verified_at, s.mfa_factor_id, s.mfa_totp_step::text AS mfa_totp_step, s.mfa_recovery_code_id, c.consumed_at
           FROM iam.sessions s JOIN iam.mfa_challenges c ON c.id = s.mfa_challenge_id WHERE s.id = $1`,
        [login.sessionId],
      );
      expect(stored.rows[0]).toMatchObject({ mfa_factor_id: factorId, mfa_totp_step: login.totpStep, mfa_recovery_code_id: login.recoveryCodeId });
      expect(stored.rows[0]!.mfa_verified_at).not.toBeNull();
      expect(stored.rows[0]!.consumed_at).not.toBeNull();
      expect(await elevationState(login.sessionId, accountId, loginProof(login)), kind).toBe("ok");
    }
  });

  it("S4. combinações inconsistentes na sessão → 23514 (nada é consumido)", async () => {
    const { accountId, factorId } = await fixture();
    const challengeId = await newLoginChallenge(accountId, false);
    const attempt = (verified: boolean, values: [string | null, string | null, string | null, string | null], recordProof: "step" | "code" | "none" = "step") =>
      txState(h.runtime, async (c) => {
        let step: string | null = null;
        let code: string | null = null;
        if (recordProof === "step") step = await recordStep(accountId, c);
        if (recordProof === "code") code = await newRecoveryCode(accountId, factorId, true, c);
        const [challenge, factor, stepValue, codeValue] = values;
        await c.query(INSERT_LOGIN_SESSION_SQL, [accountId, randomBytes(32), verified, challenge, factor, stepValue === "STEP" ? step : stepValue, codeValue === "CODE" ? code : codeValue]);
      });
    expect(await attempt(true, [challengeId, null, "STEP", null])).toBe("23514"); // sem fator
    expect(await attempt(true, [challengeId, factorId, null, null], "none")).toBe("23514"); // sem prova
    expect(await attempt(true, [null, factorId, "STEP", null])).toBe("23514"); // prova sem desafio
    expect(await attempt(false, [challengeId, factorId, "STEP", null])).toBe("23514"); // prova sem mfa_verified_at
    expect(
      await txState(h.runtime, async (c) => {
        const step = await recordStep(accountId, c);
        const code = await newRecoveryCode(accountId, factorId, true, c);
        await c.query(INSERT_LOGIN_SESSION_SQL, [accountId, randomBytes(32), true, challengeId, factorId, step, code]);
      }),
    ).toBe("23514"); // duas provas
    expect((await h.owner.query<{ consumed: boolean }>("SELECT consumed_at IS NOT NULL AS consumed FROM iam.mfa_challenges WHERE id = $1", [challengeId])).rows[0]!.consumed).toBe(false);
  });

  it("S5–S6. desafio de outra conta; fator diferente do que gravou a prova (antigo, desativado) ou de outra conta → 23514", async () => {
    const { accountId, factorId } = await fixture();
    const other = await fixture();
    const foreignChallenge = await newLoginChallenge(other.accountId, false);
    expect(
      await txState(h.runtime, async (c) => {
        const step = await recordStep(accountId, c);
        await c.query(INSERT_LOGIN_SESSION_SQL, [accountId, randomBytes(32), true, foreignChallenge, factorId, step, null]);
      }),
    ).toBe("23514");
    // Fator de outra conta com o passo desta conta.
    const challengeId = await newLoginChallenge(accountId, false);
    expect(
      await txState(h.runtime, async (c) => {
        const step = await recordStep(accountId, c);
        await c.query(INSERT_LOGIN_SESSION_SQL, [accountId, randomBytes(32), true, challengeId, other.factorId, step, null]);
      }),
    ).toBe("23514");
    // Troca de fator na conta: F1 desativado, F2 ativo; a prova é de F2, a sessão cita F1.
    await h.owner.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [factorId]);
    const f2 = (
      await h.owner.query<{ id: string }>(
        "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version) VALUES ($1, $2, $3, 1) RETURNING id",
        [accountId, randomBytes(48), randomBytes(12)],
      )
    ).rows[0]!.id;
    await h.owner.query("UPDATE iam.mfa_totp_factors SET status = 'active', last_used_step = 1 WHERE id = $1", [f2]);
    expect(
      await txState(h.runtime, async (c) => {
        const step = await recordStep(accountId, c); // grava em F2 (o ativo)
        await c.query(INSERT_LOGIN_SESSION_SQL, [accountId, randomBytes(32), true, challengeId, factorId, step, null]);
      }),
    ).toBe("23514");
    // Com F2, a mesma tentativa vale.
    expect((await loginSession(accountId, f2, "totp", { challengeId })).sessionId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("S7. desafio reutilizado por uma segunda sessão → 23514 (já consumido pela primeira)", async () => {
    const { accountId, factorId } = await fixture();
    const first = await loginSession(accountId, factorId, "totp");
    await expect(loginSession(accountId, factorId, "recovery_code", { challengeId: first.challengeId })).rejects.toMatchObject({ code: "23514" });
    expect((await h.owner.query("SELECT 1 FROM iam.sessions WHERE mfa_challenge_id = $1", [first.challengeId])).rowCount).toBe(1);
  });

  it("D. desafio consumido por OUTRA transação depois do início da transação da sessão → 23514", async () => {
    const { accountId, factorId } = await fixture();
    const challengeId = await newLoginChallenge(accountId, false);
    await h.runtime.query("BEGIN");
    let state: string;
    try {
      await h.runtime.query("SELECT 1"); // a transação da sessão já começou (now() fixado)
      await h.runtime2.query("UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [challengeId]); // outra transação, confirmada
      const step = await recordStep(accountId);
      await h.runtime.query(INSERT_LOGIN_SESSION_SQL, [accountId, randomBytes(32), true, challengeId, factorId, step, null]);
      state = "ok";
      await h.runtime.query("COMMIT");
    } catch (error) {
      state = (error as { code?: string }).code ?? "erro";
      await h.runtime.query("ROLLBACK").catch(() => undefined);
    }
    expect(state).toBe("23514");
    expect((await h.owner.query("SELECT 1 FROM iam.sessions WHERE mfa_challenge_id = $1", [challengeId])).rowCount).toBe(0);
  });

  it("E. elevação de login numa sessão nascida de OUTRO desafio (mesma conta) → 23514", async () => {
    const { accountId, factorId } = await fixture();
    const x = await loginSession(accountId, factorId, "recovery_code");
    const y = await loginSession(accountId, factorId, "totp");
    expect(await elevationState(y.sessionId, accountId, loginProof(x))).toBe("23514");
    expect(await elevationState(y.sessionId, accountId, { ...loginProof(y), challengeId: x.challengeId })).toBe("23514");
    expect(await elevationState(y.sessionId, accountId, loginProof(y))).toBe("ok");
  });

  it("F. sessão criada ANTES do consumo (mesma transação) não vira sessão de login; desafio consumido antes da criação também não", async () => {
    const { accountId, factorId } = await fixture();
    // (a) sessão comum criada, depois o desafio consumido à parte, depois a elevação de login: recusada.
    const challengeA = await newLoginChallenge(accountId, false);
    expect(
      await txState(h.runtime, async (c) => {
        const sessionId = await newVerifiedSessionWithoutProof(accountId);
        await c.query("UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [challengeA]);
        const step = await recordStep(accountId, c);
        await insertElevation(c, sessionId, accountId, { source: "login", factorId, challengeId: challengeA, totpStep: step });
      }),
    ).toBe("23514");
    // (b) desafio consumido explicitamente (fluxo antigo) e depois citado na criação da sessão: recusado.
    const challengeB = await newLoginChallenge(accountId, false);
    expect(
      await txState(h.runtime, async (c) => {
        await c.query("UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [challengeB]);
        const step = await recordStep(accountId, c);
        await c.query(INSERT_LOGIN_SESSION_SQL, [accountId, randomBytes(32), true, challengeB, factorId, step, null]);
      }),
    ).toBe("23514");
  });

  it("S8. prova da sessão é imutável (dono → 23514; papel de execução → 42501) e o papel de execução só a grava na criação", async () => {
    const { accountId, factorId } = await fixture();
    const login = await loginSession(accountId, factorId, "totp");
    for (const set of ["mfa_challenge_id = NULL", "mfa_totp_step = mfa_totp_step + 1", "mfa_factor_id = mfa_factor_id"]) {
      expect(await sqlState(h.owner, `UPDATE iam.sessions SET ${set} WHERE id = $1`, [login.sessionId]), set).toBe(set.includes("mfa_factor_id = mfa_factor_id") ? "ok" : "23514");
      expect(await sqlState(h.runtime, `UPDATE iam.sessions SET ${set} WHERE id = $1`, [login.sessionId]), set).toBe("42501");
    }
    const priv = async (text: string) => (await h.owner.query<{ ok: boolean }>(`SELECT ${text} AS ok`)).rows[0]!.ok;
    for (const column of ["mfa_challenge_id", "mfa_factor_id", "mfa_totp_step", "mfa_recovery_code_id"]) {
      expect(await priv(`has_column_privilege('torres_runtime', 'iam.sessions', '${column}', 'INSERT')`), column).toBe(true);
      expect(await priv(`has_column_privilege('torres_runtime', 'iam.sessions', '${column}', 'UPDATE')`), column).toBe(false);
    }
    expect(await priv("has_column_privilege('torres_runtime', 'iam.mfa_challenges', 'consumed_at', 'UPDATE')")).toBe(true); // já existia
    expect(await priv("has_table_privilege('torres_runtime', 'iam.sessions', 'DELETE')")).toBe(false);
  });

  it("concorrência: duas transações criando sessões com o MESMO desafio → a segunda ESPERA o consumo da primeira e é recusada (23514); só uma sessão", async () => {
    const { accountId, factorId } = await fixture();
    const challengeId = await newLoginChallenge(accountId, false);
    await h.runtime.query("BEGIN");
    let racing: Promise<LoginSession | string> | undefined;
    try {
      const code = await newRecoveryCode(accountId, factorId, true, h.runtime);
      await h.runtime.query(INSERT_LOGIN_SESSION_SQL, [accountId, randomBytes(32), true, challengeId, factorId, null, code]); // consome e trava o desafio
      racing = loginSession(accountId, factorId, "recovery_code", { client: h.runtime2, challengeId }).catch((error: { code?: string }) => error.code ?? "erro");
      await waitForLockWaiters(h.owner, 1);
      await h.runtime.query("COMMIT");
    } catch (error) {
      await h.runtime.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    expect(await racing).toBe("23514");
    expect((await h.owner.query("SELECT 1 FROM iam.sessions WHERE mfa_challenge_id = $1", [challengeId])).rowCount).toBe(1);
  });

  // --- Exclusões e FKs verificadas no COMMIT (C1) ----------------------------------------------------------

  it("C1a. exclusão da conta com tudo relacionado, em QUALQUER ordem: apagar antes o desafio e o código que são prova, depois a conta → COMMIT ok", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const totpLogin = await loginSession(accountId, factorId, "totp", { elevate: true });
    const codeLogin = await loginSession(accountId, factorId, "recovery_code", { elevate: true });
    await elevate(h.runtime, sessionId, accountId, factorId);
    await ageChallenges(h.owner, [totpLogin.challengeId, codeLogin.challengeId]);
    await h.owner.query("BEGIN");
    try {
      // Ordem desfavorável de propósito: as provas referenciadas saem antes das sessões e elevações.
      await h.owner.query("DELETE FROM iam.mfa_challenges WHERE id = ANY($1::uuid[])", [[totpLogin.challengeId, codeLogin.challengeId]]);
      await h.owner.query("DELETE FROM iam.mfa_recovery_codes WHERE id = $1", [codeLogin.recoveryCodeId]);
      await h.owner.query("DELETE FROM iam.accounts WHERE id = $1", [accountId]);
      await h.owner.query("COMMIT");
    } catch (error) {
      await h.owner.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    for (const table of ["iam.session_mfa_elevations", "iam.sessions", "iam.mfa_challenges", "iam.mfa_recovery_codes", "iam.mfa_totp_factors"]) {
      expect((await h.owner.query(`SELECT 1 FROM ${table} WHERE account_id = $1`, [accountId])).rowCount, table).toBe(0);
    }
  });

  it("C1b. exclusão ISOLADA de prova referenciada: desafio ou código → recusada no COMMIT (23503); fator ativo → recusada já no comando (guarda)", async () => {
    const { accountId, factorId } = await fixture();
    const login = await loginSession(accountId, factorId, "recovery_code", { elevate: true });
    const commitState = async (sql: string, values: unknown[]) => {
      await h.owner.query("BEGIN");
      try {
        await h.owner.query(sql, values);
        await h.owner.query("COMMIT");
        return "ok";
      } catch (error) {
        await h.owner.query("ROLLBACK").catch(() => undefined);
        return (error as { code?: string }).code ?? "erro";
      }
    };
    expect(await commitState("DELETE FROM iam.mfa_challenges WHERE id = $1", [login.challengeId])).toBe("42501"); // mínimo de 48 h
    await ageChallenges(h.owner, [login.challengeId]);
    expect(await commitState("DELETE FROM iam.mfa_challenges WHERE id = $1", [login.challengeId])).toBe("23503");
    expect(await commitState("DELETE FROM iam.mfa_recovery_codes WHERE id = $1", [login.recoveryCodeId])).toBe("23503");
    expect(await commitState("DELETE FROM iam.mfa_totp_factors WHERE id = $1", [factorId])).toBe("23514");
    expect((await h.owner.query("SELECT 1 FROM iam.mfa_challenges WHERE id = $1", [login.challengeId])).rowCount).toBe(1);
    expect((await h.owner.query("SELECT 1 FROM iam.mfa_recovery_codes WHERE id = $1", [login.recoveryCodeId])).rowCount).toBe(1);
  });

  // --- Concorrência (duas sessões do papel de execução) ---------------------------------------------------

  it.each(["totp", "recovery_code", "login"] as const)(
    "concorrência: a MESMA prova (%s) em duas conexões → a segunda ESPERA no índice único e recebe 23505; só uma elevação",
    async (kind) => {
      const { accountId, sessionId, factorId } = await fixture();
      let proof: Proof;
      let first = sessionId;
      let second = sessionId;
      if (kind === "totp") proof = await totpProof(accountId, factorId);
      else if (kind === "recovery_code") proof = { source: "recovery_code", factorId, recoveryCodeId: await newRecoveryCode(accountId, factorId) };
      else {
        const login = await loginSession(accountId, factorId, "totp");
        first = login.sessionId;
        second = login.sessionId;
        proof = loginProof(login);
      }
      await h.runtime.query("BEGIN");
      let racing: Promise<string> | undefined;
      try {
        await insertElevation(h.runtime, first, accountId, proof);
        racing = elevationState(second, accountId, proof, 600, h.runtime2);
        await waitForLockWaiters(h.owner, 1);
        await h.runtime.query("COMMIT");
      } catch (error) {
        await h.runtime.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
      expect(await racing).toBe("23505");
      const column = kind === "totp" ? "totp_step" : kind === "recovery_code" ? "recovery_code_id" : "login_challenge_id";
      const value = kind === "totp" ? proof.totpStep! : kind === "recovery_code" ? proof.recoveryCodeId! : proof.challengeId!;
      expect(await countFor(accountId, factorId, column, value)).toBe(1); // só a prova DESTA corrida (conta e fator)
    },
  );

  it("concorrência: criação em andamento × revogação da sessão → a revogação ESPERA e, ao concluir, revoga também a elevação nova", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const proof = await totpProof(accountId, factorId);
    await h.runtime.query("BEGIN");
    try {
      await insertElevation(h.runtime, sessionId, accountId, proof); // trava a sessão FOR SHARE até o COMMIT
      const revoke = h.runtime2.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1 RETURNING id", [sessionId]);
      await waitForLockWaiters(h.owner, 1);
      await h.runtime.query("COMMIT");
      expect((await revoke).rowCount).toBe(1);
    } catch (error) {
      await h.runtime.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    const rows = await h.owner.query<{ revoked_at: Date | null }>("SELECT revoked_at FROM iam.session_mfa_elevations WHERE session_id = $1", [sessionId]);
    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0]!.revoked_at).not.toBeNull();
    expect(await active(sessionId, accountId)).toBe(0);
  });

  it("concorrência: revogação da sessão em andamento × criação → a criação ESPERA e, ao ver a sessão revogada, é recusada (23514)", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const proof = await totpProof(accountId, factorId);
    await h.runtime2.query("BEGIN");
    let creation: Promise<string> | undefined;
    try {
      await h.runtime2.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1", [sessionId]);
      creation = elevationState(sessionId, accountId, proof);
      await waitForLockWaiters(h.owner, 1);
      await h.runtime2.query("COMMIT");
    } catch (error) {
      await h.runtime2.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    expect(await creation).toBe("23514");
    expect((await h.owner.query("SELECT 1 FROM iam.session_mfa_elevations WHERE session_id = $1", [sessionId])).rowCount).toBe(0);
  });

  it("concorrência: duas revogações da mesma elevação → a segunda espera e é recusada (23514) ou não encontra nada (filtro revoked_at IS NULL)", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const id = (await elevate(h.runtime, sessionId, accountId, factorId)).id;
    await h.runtime.query("BEGIN");
    let second: Promise<string> | undefined;
    try {
      await h.runtime.query("UPDATE iam.session_mfa_elevations SET revoked_at = now() WHERE id = $1", [id]);
      second = sqlState(h.runtime2, "UPDATE iam.session_mfa_elevations SET revoked_at = now() WHERE id = $1", [id]);
      await waitForLockWaiters(h.owner, 1);
      await h.runtime.query("COMMIT");
    } catch (error) {
      await h.runtime.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    expect(await second).toBe("23514");
    const filtered = await h.runtime2.query("UPDATE iam.session_mfa_elevations SET revoked_at = now() WHERE id = $1 AND revoked_at IS NULL RETURNING id", [id]);
    expect(filtered.rowCount).toBe(0);
    expect((await row(id)).revoked_at).not.toBeNull();
  });

  it("concorrência: duas criações simultâneas na mesma sessão com provas DIFERENTES → ambas valem (uma linha por prova)", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    const totp = await totpProof(accountId, factorId);
    const recovery: Proof = { source: "recovery_code", factorId, recoveryCodeId: await newRecoveryCode(accountId, factorId) };
    const [a, b] = await Promise.all([elevationState(sessionId, accountId, totp), elevationState(sessionId, accountId, recovery, 600, h.runtime2)]);
    expect([a, b]).toEqual(["ok", "ok"]);
    expect(await active(sessionId, accountId)).toBe(2);
  });

  // ===========================================================================================================
  // P1.5.2.5.3 — repositórios da API sobre o esquema real (papel de execução): elevação de login e posterior,
  // N4 com FOR SHARE (anti-TOCTOU), gerenciamento de sessões e client_label na rotação/troca de empresa.
  // ===========================================================================================================

  const rt = () => h.runtime as never;
  const rt2 = () => h.runtime2 as never;
  const PRODUCT_TYPES = ["PLATFORM_ADMIN", "TENANT_MEMBER", "PENDING_INSPECTOR"] as const;
  const eventsOf = async (accountId: string, event: string) =>
    (await h.owner.query<{ session_id: string | null }>("SELECT session_id FROM iam.auth_events WHERE account_id = $1 AND event = $2 ORDER BY id", [accountId, event])).rows;
  const sessionRow = async (id: string) =>
    (
      await h.owner.query<{ revoked_reason: string | null; client_label: string | null; mfa_verified_at: Date | null; mfa_challenge_id: string | null; mfa_factor_id: string | null }>(
        "SELECT revoked_reason, client_label, mfa_verified_at, mfa_challenge_id, mfa_factor_id FROM iam.sessions WHERE id = $1",
        [id],
      )
    ).rows[0];
  const elevationsOf = async (sessionId: string) =>
    (await h.owner.query<{ revoked_at: Date | null }>("SELECT revoked_at FROM iam.session_mfa_elevations WHERE session_id = $1", [sessionId])).rows;

  /** Direito N4 pelo caminho real (estado lido do banco; `strict` do ambiente). */
  const grantFor = async (session: { sessionId: string; accountId: string }, environment: "production" | "test" = "production") => {
    const { grant } = await authorizeRecentMfa({ service: createRecentMfaService({ db: rt() }), environment, session });
    if (!grant) throw new Error("pré-condição: sessão sem direito N4");
    return grant;
  };

  it("N1. elevação de login (repositório da API) na MESMA transação da sessão: prova igual à da sessão, 10 min; prova divergente → 23514 e ROLLBACK de tudo", async () => {
    const { accountId, factorId } = await fixture();
    // Sucesso: passo, sessão (consome o desafio) e elevação numa transação.
    const login = await loginSession(accountId, factorId, "totp");
    const ok = await insertMfaElevation(rt(), {
      sessionId: login.sessionId,
      accountId,
      ttlMs: MFA_ELEVATION_TTL_MS,
      proof: { source: "login", factorId, loginChallengeId: login.challengeId, totpStep: Number(login.totpStep), recoveryCodeId: null },
    });
    expect(ok.expiresAt.getTime() - ok.createdAt.getTime()).toBeGreaterThan(MFA_ELEVATION_TTL_MS - 2_000);
    expect(ok.expiresAt.getTime() - ok.createdAt.getTime()).toBeLessThanOrEqual(MFA_ELEVATION_TTL_MS);
    expect(await lockRecentMfaElevation(rt(), { sessionId: login.sessionId, accountId })).not.toBeNull();

    // Falha: prova da elevação diferente da sessão → tudo desfeito (desafio não consumido, passo não avança, sem sessão).
    const challengeId = await newLoginChallenge(accountId, false);
    const stepBefore = (await h.owner.query<{ s: string }>("SELECT last_used_step::text AS s FROM iam.mfa_totp_factors WHERE id = $1", [factorId])).rows[0]!.s;
    const state = await txState(h.runtime, async (c) => {
      const step = await recordStep(accountId, c);
      const sessionId = (await c.query<{ id: string }>(INSERT_LOGIN_SESSION_SQL, [accountId, randomBytes(32), true, challengeId, factorId, step, null])).rows[0]!.id;
      await insertMfaElevation(c as never, {
        sessionId,
        accountId,
        ttlMs: MFA_ELEVATION_TTL_MS,
        proof: { source: "login", factorId, loginChallengeId: challengeId, totpStep: Number(step) - 1, recoveryCodeId: null },
      });
    });
    expect(state).toBe("23514");
    expect((await h.owner.query("SELECT 1 FROM iam.sessions WHERE mfa_challenge_id = $1", [challengeId])).rowCount).toBe(0);
    expect((await h.owner.query("SELECT consumed_at FROM iam.mfa_challenges WHERE id = $1", [challengeId])).rows[0]).toEqual({ consumed_at: null });
    expect((await h.owner.query<{ s: string }>("SELECT last_used_step::text AS s FROM iam.mfa_totp_factors WHERE id = $1", [factorId])).rows[0]!.s).toBe(stepBefore);
  });

  it("N2. elevação de login por código de recuperação: mesmo código da sessão; reuso do código noutra elevação → 23505", async () => {
    const { accountId, factorId } = await fixture();
    const login = await loginSession(accountId, factorId, "recovery_code");
    const proof = { source: "login" as const, factorId, loginChallengeId: login.challengeId, totpStep: null, recoveryCodeId: login.recoveryCodeId };
    await insertMfaElevation(rt(), { sessionId: login.sessionId, accountId, ttlMs: MFA_ELEVATION_TTL_MS, proof });
    const again = await txState(h.runtime, (c) =>
      insertMfaElevation(c as never, {
        sessionId: login.sessionId,
        accountId,
        ttlMs: MFA_ELEVATION_TTL_MS,
        proof: { source: "recovery_code", factorId, recoveryCodeId: login.recoveryCodeId! },
      }),
    );
    expect(["23505", "23514"]).toContain(again);
  });

  it("N3. elevação posterior TOTP e código: N4 vale só para a sessão e a conta dela; estado de leitura coerente", async () => {
    const a = await fixture();
    const b = await fixture();
    const otherSessionOfA = await newSession(h.owner, a.accountId);
    const step = Number(await recordStep(a.accountId));
    await insertMfaElevation(rt(), { sessionId: a.sessionId, accountId: a.accountId, ttlMs: MFA_ELEVATION_TTL_MS, proof: { source: "totp", factorId: a.factorId, totpStep: step } });
    expect(await lockRecentMfaElevation(rt(), { sessionId: a.sessionId, accountId: a.accountId })).not.toBeNull();
    // Outra sessão da mesma conta, outra conta, conta trocada: nada.
    expect(await lockRecentMfaElevation(rt(), { sessionId: otherSessionOfA, accountId: a.accountId })).toBeNull();
    expect(await lockRecentMfaElevation(rt(), { sessionId: a.sessionId, accountId: b.accountId })).toBeNull();
    expect(await lockRecentMfaElevation(rt(), { sessionId: b.sessionId, accountId: b.accountId })).toBeNull();
    expect(await readRecentMfaState(rt(), { sessionId: a.sessionId, accountId: a.accountId })).toMatchObject({ factorActive: true, elevatedUntil: expect.any(Date) });
    expect(await readRecentMfaState(rt(), { sessionId: otherSessionOfA, accountId: a.accountId })).toEqual({ factorActive: true, elevatedUntil: null });
    // Código de recuperação consumido → elevação.
    const codeId = await newRecoveryCode(b.accountId, b.factorId);
    await insertMfaElevation(rt(), { sessionId: b.sessionId, accountId: b.accountId, ttlMs: MFA_ELEVATION_TTL_MS, proof: { source: "recovery_code", factorId: b.factorId, recoveryCodeId: codeId } });
    expect(await lockRecentMfaElevation(rt(), { sessionId: b.sessionId, accountId: b.accountId })).not.toBeNull();
    // Mesma prova outra vez → 23505.
    const replay = await txState(h.runtime, (c) =>
      insertMfaElevation(c as never, { sessionId: b.sessionId, accountId: b.accountId, ttlMs: MFA_ELEVATION_TTL_MS, proof: { source: "recovery_code", factorId: b.factorId, recoveryCodeId: codeId } }),
    );
    expect(replay).toBe("23505");
  });

  it("N4. elevação expirada ou revogada não vale; fator desativado depois também não", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    await elevate(h.runtime, sessionId, accountId, factorId, 1);
    await h.owner.query("SELECT pg_sleep(1.2)");
    expect(await lockRecentMfaElevation(rt(), { sessionId, accountId })).toBeNull();
    const fresh = await elevate(h.runtime, sessionId, accountId, factorId);
    expect(await lockRecentMfaElevation(rt(), { sessionId, accountId })).not.toBeNull();
    await h.runtime.query("UPDATE iam.session_mfa_elevations SET revoked_at = now() WHERE id = $1", [fresh.id]);
    expect(await lockRecentMfaElevation(rt(), { sessionId, accountId })).toBeNull();
    await elevate(h.runtime, sessionId, accountId, factorId);
    await h.owner.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [factorId]);
    expect(await lockRecentMfaElevation(rt(), { sessionId, accountId })).toBeNull();
  });

  it("N5. fora de production, conta sem fator: a reconferência trava a sessão ativa; com fator ativo ou sessão revogada → 403", async () => {
    const plain = await fixture("none");
    const grant = await grantFor(plain, "test");
    expect(await txState(h.runtime, (c) => confirmRecentMfa(c as never, grant))).toBe("ok");
    expect((await authorizeRecentMfa({ service: createRecentMfaService({ db: rt() }), environment: "production", session: plain })).grant).toBeNull();
    await h.runtime.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1", [plain.sessionId]);
    expect(await txState(h.runtime, (c) => confirmRecentMfa(c as never, grant))).toBe("MFA_ELEVATION_REQUIRED");
    // Direito emitido sem fator; o fator é ativado antes da operação → exige elevação.
    const pending = await fixture("pending");
    const early = await grantFor(pending, "test");
    await h.runtime.query(ACTIVATE_FACTOR_SQL, [pending.factorId, pending.accountId, 1]);
    expect(await txState(h.runtime, (c) => confirmRecentMfa(c as never, early))).toBe("MFA_ELEVATION_REQUIRED");
  });

  it("N6. anti-TOCTOU: operação N4 em andamento (FOR SHARE) × revogação da sessão → a revogação ESPERA o COMMIT e então revoga a elevação", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    await elevate(h.runtime, sessionId, accountId, factorId);
    await h.runtime.query("BEGIN");
    try {
      expect(await lockRecentMfaElevation(rt(), { sessionId, accountId })).not.toBeNull();
      const revoking = h.runtime2.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'user_revoked' WHERE id = $1", [sessionId]);
      await waitForLockWaiters(h.owner, 1);
      await h.runtime.query("COMMIT");
      await revoking;
    } catch (error) {
      await h.runtime.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    expect(await active(sessionId, accountId)).toBe(0);
    expect((await elevationsOf(sessionId)).every((e) => e.revoked_at !== null)).toBe(true);
  });

  it("N7. anti-TOCTOU: revogação em andamento × reconferência N4 → a reconferência ESPERA e, vendo a sessão revogada, recusa", async () => {
    const { accountId, sessionId, factorId } = await fixture();
    await elevate(h.runtime, sessionId, accountId, factorId);
    await h.runtime2.query("BEGIN");
    await h.runtime2.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'user_revoked' WHERE id = $1", [sessionId]);
    const confirming = (async () => {
      await h.runtime.query("BEGIN");
      try {
        return await lockRecentMfaElevation(rt(), { sessionId, accountId });
      } finally {
        await h.runtime.query("COMMIT");
      }
    })();
    await waitForLockWaiters(h.owner, 1);
    await h.runtime2.query("COMMIT");
    expect(await confirming).toBeNull();
  });

  it("G1. revogar as demais: só as OUTRAS sessões ativas da conta (user_revoked), elevações delas revogadas; outra conta intocada; UM logout_all", async () => {
    const a = await fixture();
    const b = await fixture();
    const others = [await newSession(h.owner, a.accountId), await newSession(h.owner, a.accountId)];
    await elevate(h.runtime, others[0]!, a.accountId, a.factorId);
    const ipHash = randomBytes(32);
    expect(await revokeOtherAccountSessions(rt(), { accountId: a.accountId, currentSessionId: a.sessionId, principalTypes: PRODUCT_TYPES, ipHash })).toBe(2);
    for (const id of others) expect((await sessionRow(id))!.revoked_reason).toBe("user_revoked");
    expect((await sessionRow(a.sessionId))!.revoked_reason).toBeNull();
    expect((await sessionRow(b.sessionId))!.revoked_reason).toBeNull();
    expect((await elevationsOf(others[0]!)).every((e) => e.revoked_at !== null)).toBe(true);
    expect(await eventsOf(a.accountId, "logout_all")).toEqual([{ session_id: a.sessionId }]);
    // Idempotente: nada mais a revogar, nenhuma auditoria nova.
    expect(await revokeOtherAccountSessions(rt(), { accountId: a.accountId, currentSessionId: a.sessionId, principalTypes: PRODUCT_TYPES, ipHash })).toBe(0);
    expect(await eventsOf(a.accountId, "logout_all")).toHaveLength(1);
  });

  it("G2. revogar uma sessão: da própria conta → session_revoked; de OUTRA conta → not_found sem efeito; já revogada → idempotente", async () => {
    const a = await fixture();
    const b = await fixture();
    const target = await newSession(h.owner, a.accountId);
    const ipHash = randomBytes(32);
    const input = { accountId: a.accountId, currentSessionId: a.sessionId, principalTypes: PRODUCT_TYPES, ipHash };
    expect(await revokeAccountSession(rt(), { ...input, targetSessionId: b.sessionId })).toBe("not_found");
    expect((await sessionRow(b.sessionId))!.revoked_reason).toBeNull();
    expect(await revokeAccountSession(rt(), { ...input, targetSessionId: target })).toBe("revoked");
    expect(await revokeAccountSession(rt(), { ...input, targetSessionId: target })).toBe("already_inactive");
    expect(await eventsOf(a.accountId, "session_revoked")).toEqual([{ session_id: target }]);
    expect(await eventsOf(b.accountId, "session_revoked")).toEqual([]);
    await expect(revokeAccountSession(rt(), { ...input, targetSessionId: a.sessionId })).rejects.toThrow(RangeError);
  });

  it("G3. listagem: só sessões ATIVAS da própria conta, atual primeiro, com rótulo; nada de outra conta", async () => {
    const a = await fixture();
    const b = await fixture();
    const labeled = await newSession(h.owner, a.accountId, { clientLabel: "Chrome · Windows" });
    const revoked = await newSession(h.owner, a.accountId);
    await h.runtime.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1", [revoked]);
    const list = await listAccountSessions(rt(), { accountId: a.accountId, currentSessionId: a.sessionId, principalTypes: PRODUCT_TYPES });
    expect(list.map((s) => s.id).sort()).toEqual([a.sessionId, labeled].sort());
    expect(list[0]).toMatchObject({ id: a.sessionId, current: true });
    expect(list.find((s) => s.id === labeled)).toMatchObject({ clientLabel: "Chrome · Windows", current: false, mfaVerified: false });
    expect(list.map((s) => s.id)).not.toContain(b.sessionId);
  });

  it("G4. revogações da mesma conta em série: a segunda ESPERA a trava da conta e conclui depois do COMMIT da primeira", async () => {
    const { accountId } = await fixture();
    await h.runtime.query("BEGIN");
    try {
      expect(await lockManagingAccount(rt(), accountId)).toEqual({ factorActive: true });
      const second = (async () => {
        await h.runtime2.query("BEGIN");
        try {
          return await lockManagingAccount(rt2(), accountId);
        } finally {
          await h.runtime2.query("COMMIT");
        }
      })();
      await waitForLockWaiters(h.owner, 1);
      await h.runtime.query("COMMIT");
      expect(await second).toEqual({ factorActive: true });
    } catch (error) {
      await h.runtime.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    const plain = await fixture("none");
    expect(await lockManagingAccount(rt(), plain.accountId)).toEqual({ factorActive: false });
  });

  it("L1. rotação: client_label copiado da anterior; mfa_verified_at mantido SEM a prova do login; elevação NÃO herdada", async () => {
    const { accountId, factorId } = await fixture();
    const login = await loginSession(accountId, factorId, "totp", { elevate: true });
    await h.owner.query("UPDATE iam.sessions SET client_label = 'Firefox · Linux' WHERE id = $1", [login.sessionId]);
    const rotated = await rotateSession(rt(), login.sessionId, randomBytes(32), 30 * 60_000);
    expect(rotated).not.toBeNull();
    expect(await sessionRow(rotated!.id)).toMatchObject({ client_label: "Firefox · Linux", mfa_verified_at: expect.any(Date), mfa_challenge_id: null, mfa_factor_id: null });
    expect(await elevationsOf(rotated!.id)).toEqual([]);
    expect((await elevationsOf(login.sessionId)).every((e) => e.revoked_at !== null)).toBe(true);
    expect(await lockRecentMfaElevation(rt(), { sessionId: rotated!.id, accountId })).toBeNull();
  });

  it("L2. troca de empresa: client_label copiado; a elevação anterior é revogada e a nova sessão nasce sem elevação", async () => {
    const { accountId, factorId } = await fixture();
    const tenantId = randomUUID();
    await h.owner.query("INSERT INTO tenancy.tenants (id, status) VALUES ($1, 'active')", [tenantId]);
    await h.owner.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, 'INSPECTOR', 'active')", [accountId, tenantId]);
    const sessionId = (
      await h.owner.query<{ id: string }>(
        `INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at, client_label)
         VALUES ($1, $2, 'TENANT_MEMBER', now() + interval '30 minutes', now() + interval '12 hours', 'Safari · iOS') RETURNING id`,
        [accountId, randomBytes(32)],
      )
    ).rows[0]!.id;
    await elevate(h.runtime, sessionId, accountId, factorId);
    const switched = await switchActiveTenant(rt(), { sessionId, tenantId, newTokenHash: randomBytes(32), idleTimeoutMs: 30 * 60_000, superAdminRequiresMfa: false });
    expect(switched).not.toBeNull();
    expect(await sessionRow(switched!.id)).toMatchObject({ client_label: "Safari · iOS", mfa_challenge_id: null });
    expect(await elevationsOf(switched!.id)).toEqual([]);
    expect((await elevationsOf(sessionId)).every((e) => e.revoked_at !== null)).toBe(true);
    expect(await lockRecentMfaElevation(rt(), { sessionId: switched!.id, accountId })).toBeNull();
  });

  it("A1. auditoria pelo papel de execução: mfa_elevated, session_revoked e logout_all aceitos pela política de INSERT (RLS)", async () => {
    const { accountId, sessionId } = await fixture();
    for (const event of ["mfa_elevated", "session_revoked", "logout_all"]) {
      expect(await sqlState(h.runtime, "INSERT INTO iam.auth_events (account_id, event, session_id) VALUES ($1, $2, $3)", [accountId, event, sessionId]), event).toBe("ok");
    }
  });

  // -----------------------------------------------------------------------------------------------------------
  // M1 — ordem sessão → elevação. A revogação é pausada ENTRE as duas travas dela (o UPDATE real as obtém
  // numa instrução só), o ponto em que a ordem inversa do N4 fecharia o ciclo e daria 40P01.
  // -----------------------------------------------------------------------------------------------------------

  const REVOKE_SQL = "UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'user_revoked' WHERE id = $1";

  const elevated = async () => {
    const f = await fixture();
    const elevation = await elevate(h.runtime, f.sessionId, f.accountId, f.factorId);
    return { ...f, elevationId: elevation.id, grant: await grantFor(f) };
  };
  /** Segura a transação de `client` aberta durante `work`; COMMIT no fim, ROLLBACK em erro. */
  const holding = async (client: Client, work: () => Promise<void>) => {
    await client.query("BEGIN");
    try {
      await work();
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  };

  it("M1a. revogação primeiro, com a sessão travada e a elevação ainda não: N4 espera na SESSÃO sem segurar a elevação; sem 40P01; N4 recusada", async () => {
    const f = await elevated();
    let operation!: Promise<string>;
    await holding(h.runtime2, async () => {
      await h.runtime2.query("SELECT 1 FROM iam.sessions WHERE id = $1 FOR NO KEY UPDATE", [f.sessionId]);
      operation = txState(h.runtime, (c) => confirmRecentMfa(c as never, f.grant));
      await waitForLockWaiters(h.owner, 1);
      await h.runtime2.query(REVOKE_SQL, [f.sessionId]); // o gatilho trava a elevação: com a ordem antiga, 40P01
    });
    expect(await operation).toBe("MFA_ELEVATION_REQUIRED");
    expect((await row(f.elevationId))!.revoked_at).not.toBeNull();
  });

  it("M1b. N4 primeiro, com a sessão travada e a elevação ainda não: a revogação espera; N4 obtém a elevação e conclui; depois a revogação conclui", async () => {
    const f = await elevated();
    let revocation!: Promise<string>;
    await holding(h.runtime, async () => {
      expect(await lockActiveSession(rt(), f)).toBe(true);
      revocation = sqlState(h.runtime2, REVOKE_SQL, [f.sessionId]);
      await waitForLockWaiters(h.owner, 1);
      expect(await lockElevationOfLockedSession(rt(), f)).not.toBeNull();
      expect((await row(f.elevationId))!.revoked_at).toBeNull(); // válida durante a operação
    });
    expect(await revocation).toBe("ok");
    expect((await row(f.elevationId))!.revoked_at).not.toBeNull();
  });

  it("M1c. revogação só da ELEVAÇÃO: com a N4 em andamento, espera; iniciada primeiro, a N4 espera e é recusada; desfeita, a N4 conclui", async () => {
    const REVOKE_ELEVATION = "UPDATE iam.session_mfa_elevations SET revoked_at = now() WHERE id = $1";
    const first = await elevated();
    let revocation!: Promise<string>;
    await holding(h.runtime, async () => {
      await confirmRecentMfa(rt(), first.grant);
      revocation = sqlState(h.runtime2, REVOKE_ELEVATION, [first.elevationId]);
      await waitForLockWaiters(h.owner, 1);
      expect((await row(first.elevationId))!.revoked_at).toBeNull();
    });
    expect(await revocation).toBe("ok");

    for (const [end, expected] of [
      ["COMMIT", "MFA_ELEVATION_REQUIRED"],
      ["ROLLBACK", "ok"],
    ] as const) {
      const f = await elevated();
      await h.runtime2.query("BEGIN");
      await h.runtime2.query(REVOKE_ELEVATION, [f.elevationId]);
      const operation = txState(h.runtime, (c) => confirmRecentMfa(c as never, f.grant));
      try {
        await waitForLockWaiters(h.owner, 1);
      } finally {
        await h.runtime2.query(end);
      }
      expect(await operation, end).toBe(expected);
    }
  });

  it("M1e. elevação que VENCE enquanto a N4 espera a trava: recusada, mesmo se quem segurava desiste sem alterar nada", async () => {
    for (const end of ["COMMIT", "ROLLBACK"] as const) {
      const f = await fixture();
      const elevation = await elevate(h.runtime, f.sessionId, f.accountId, f.factorId, 2);
      const grant = await grantFor(f);
      await h.runtime2.query("BEGIN");
      await h.runtime2.query("SELECT 1 FROM iam.session_mfa_elevations WHERE id = $1 FOR UPDATE", [elevation.id]);
      const operation = txState(h.runtime, (c) => confirmRecentMfa(c as never, grant));
      try {
        await waitForLockWaiters(h.owner, 1); // chegou à trava ainda no prazo
        expect(await active(f.sessionId, f.accountId)).toBe(1);
        await new Promise((resolve) => setTimeout(resolve, elevation.expires_at.getTime() - Date.now() + 200));
      } finally {
        await h.runtime2.query(end);
      }
      expect(await operation, end).toBe("MFA_ELEVATION_REQUIRED");
      expect((await row(elevation.id))!.revoked_at).toBeNull();
    }
  });

  it("M1d. duas operações N4 com a MESMA elevação não se bloqueiam; a revogação espera as duas", async () => {
    const f = await elevated();
    let revocation!: Promise<unknown>;
    await holding(h.runtime, async () => {
      await confirmRecentMfa(rt(), f.grant);
      await holding(h.runtime2, async () => {
        await confirmRecentMfa(rt2(), f.grant);
        revocation = h.owner.query(REVOKE_SQL, [f.sessionId]);
      });
      expect((await h.runtime2.query("SELECT 1 FROM iam.sessions WHERE id = $1 AND revoked_at IS NULL", [f.sessionId])).rowCount).toBe(1);
    });
    await revocation;
    expect((await row(f.elevationId))!.revoked_at).not.toBeNull();
  });

  // -----------------------------------------------------------------------------------------------------------
  // A1 — sucessoras × revogação, pelo serviço real (senha já conferida: a verificação é um duplo).
  // -----------------------------------------------------------------------------------------------------------

  const managementOn = (client: Client) =>
    createSessionManagementService({
      db: {
        query: (text: string, values?: unknown[]) => client.query(text, values),
        transaction: async (work: (tx: unknown) => Promise<unknown>) => {
          await client.query("BEGIN");
          try {
            const result = await work(client);
            await client.query("COMMIT");
            return result;
          } catch (error) {
            await client.query("ROLLBACK");
            throw error;
          }
        },
      } as never,
      passwords: { verify: async () => ({ ok: true }) },
      attemptKeys: createAttemptKeys(new Secret(Buffer.from("chave-ficticia-de-teste-p15253-integracao-01"))),
    });
  const revokeAs = (client: Client, session: { sessionId: string; accountId: string }, target: SessionRevocationTarget) =>
    managementOn(client).revoke({ ...session, product: "vistoria" } as SessionPrincipal, target, { password: "senha-ficticia", ip: undefined });

  /** Conta sem MFA: sessão atual (C) e outra sessão (X) de TENANT_MEMBER, com uma empresa selecionável. */
  const successorFixture = async () => {
    const current = await fixture("none");
    const tenantId = randomUUID();
    await h.owner.query("INSERT INTO tenancy.tenants (id, status) VALUES ($1, 'active')", [tenantId]);
    await h.owner.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, 'INSPECTOR', 'active')", [current.accountId, tenantId]);
    const x = (
      await h.owner.query<{ id: string }>(
        `INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at)
         VALUES ($1, $2, 'TENANT_MEMBER', now() + interval '30 minutes', now() + interval '12 hours') RETURNING id`,
        [current.accountId, randomBytes(32)],
      )
    ).rows[0]!.id;
    return { current, tenantId, x };
  };
  type SuccessorFixture = Awaited<ReturnType<typeof successorFixture>>;
  const replaceBy = {
    "troca de empresa": (client: Client, f: SuccessorFixture) =>
      switchActiveTenant(client as never, { sessionId: f.x, tenantId: f.tenantId, newTokenHash: randomBytes(32), idleTimeoutMs: 1_800_000, superAdminRequiresMfa: false }),
    rotação: (client: Client, f: SuccessorFixture) => rotateSession(client as never, f.x, randomBytes(32), 1_800_000),
  };
  const activeIds = async (accountId: string) =>
    (await h.owner.query<{ id: string }>("SELECT id FROM iam.sessions WHERE account_id = $1 AND revoked_at IS NULL", [accountId])).rows.map((r) => r.id);

  describe.each(Object.entries(replaceBy))("A1 — %s", (_label, replace) => {
    it("listar X, substituir por X′ e revogar X → X′ é revogada (session_revoked aponta X′); repetir é idempotente", async () => {
      const f = await successorFixture();
      const successor = (await replace(h.runtime, f))!;
      const target = { kind: "one", sessionId: f.x } as const;
      expect(await revokeAs(h.runtime, f.current, target)).toEqual({ ok: true, kind: "one", outcome: "revoked" });
      expect((await sessionRow(successor.id))!.revoked_reason).toBe("user_revoked");
      expect(await activeIds(f.current.accountId)).toEqual([f.current.sessionId]);
      expect(await eventsOf(f.current.accountId, "session_revoked")).toEqual([{ session_id: successor.id }]);
      expect(await revokeAs(h.runtime, f.current, target)).toEqual({ ok: true, kind: "one", outcome: "already_inactive" });
    });

    it.each([["others"], ["one"]] as const)("substituição em andamento × revogação (%s): a revogação ESPERA a conta e alcança X′", async (kind) => {
      const f = await successorFixture();
      let revoking!: ReturnType<typeof revokeAs>;
      await holding(h.runtime, async () => {
        expect(await replace(h.runtime, f)).not.toBeNull();
        revoking = revokeAs(h.runtime2, f.current, kind === "one" ? { kind, sessionId: f.x } : { kind });
        await waitForLockWaiters(h.owner, 1);
      });
      expect(await revoking).toMatchObject({ ok: true });
      expect(await activeIds(f.current.accountId)).toEqual([f.current.sessionId]);
    });

    it("revogação em andamento (só a conta travada) × substituição: a substituição ESPERA e não cria sucessora", async () => {
      const f = await successorFixture();
      let replacing!: ReturnType<typeof replace>;
      await holding(h.runtime, async () => {
        await lockManagingAccount(rt(), f.current.accountId);
        replacing = replace(h.runtime2, f);
        await waitForLockWaiters(h.owner, 1);
        const revoked = await revokeOtherAccountSessions(rt(), {
          accountId: f.current.accountId,
          currentSessionId: f.current.sessionId,
          principalTypes: PRODUCT_TYPES,
          ipHash: randomBytes(32),
        });
        expect(revoked).toBe(1);
      });
      expect(await replacing).toBeNull();
      expect(await activeIds(f.current.accountId)).toEqual([f.current.sessionId]);
    });

    it("família da sessão atual preservada: de X′, revogar a antecessora X → current_session; de outra conta → not_found", async () => {
      const f = await successorFixture();
      const successor = (await replace(h.runtime, f))!;
      const asSuccessor = { sessionId: successor.id, accountId: f.current.accountId };
      expect(await revokeAs(h.runtime, asSuccessor, { kind: "one", sessionId: f.x })).toEqual({ ok: false, kind: "current_session" });
      const stranger = await fixture("none");
      expect(await revokeAs(h.runtime, stranger, { kind: "one", sessionId: f.x })).toEqual({ ok: false, kind: "not_found" });
      expect((await activeIds(f.current.accountId)).sort()).toEqual([f.current.sessionId, successor.id].sort());
    });
  });

  // -----------------------------------------------------------------------------------------------------------
  // M2 — o fator é lido DEPOIS da espera pela conta
  // -----------------------------------------------------------------------------------------------------------

  it("M2a. MFA ativado enquanto a revogação espera a conta: ela vê o fator e exige elevação (a senha não basta)", async () => {
    const f = await fixture("pending");
    const other = await newSession(h.owner, f.accountId);
    let revoking!: ReturnType<typeof revokeAs>;
    await holding(h.runtime, async () => {
      await h.runtime.query(LOCK_MFA_ACCOUNT_SQL, [f.accountId]);
      expect((await h.runtime.query(ACTIVATE_FACTOR_SQL, [f.factorId, f.accountId, 1])).rowCount).toBe(1);
      revoking = revokeAs(h.runtime2, f, { kind: "others" });
      await waitForLockWaiters(h.owner, 1);
    });
    expect(await revoking).toEqual({ ok: false, kind: "mfa_elevation_required" });
    expect((await sessionRow(other))!.revoked_reason).toBeNull();
  });

  it("M2b. MFA desativado enquanto a revogação espera a conta: a elevação não vale mais e a senha, não conferida, é exigida", async () => {
    const f = await elevated();
    const other = await newSession(h.owner, f.accountId);
    let revoking!: ReturnType<typeof revokeAs>;
    await withOwnerClient(h, (admin) =>
      holding(admin, async () => {
        await admin.query(LOCK_MFA_ACCOUNT_SQL, [f.accountId]);
        await admin.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [f.factorId]);
        revoking = revokeAs(h.runtime2, f, { kind: "others" });
        await waitForLockWaiters(h.owner, 1);
      }),
    );
    expect(await revoking).toMatchObject({ ok: false, kind: "reauthentication_required" });
    expect((await sessionRow(other))!.revoked_reason).toBeNull();
  });
});

// P1.5.2.5.4: casos da prova N5 num módulo próprio, registrados aqui porque a lista de arquivos do wrapper é fixa.
describeMfaOperationProofs(resolution);
// P1.5.2.5.5: revogação de bootstrap com prova, pela mesma razão.
describeBootstrapRevocationProof(resolution);
// P1.5.2.5.6: serviço e rotas dessa revogação, pela mesma razão.
describeBootstrapRevocationService(resolution);
