import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { DISABLE_ACCOUNT_FACTORS_SQL } from "../../server/src/modules/platform-admin/mfa-reset.ts";
import { RECORD_ADMIN_OPERATION_SQL } from "../../server/src/modules/platform-admin/admin-operations.ts";
import { AdminRefusedError, confirmationPhrase, LOCK_MFA_FACTORS_SQL } from "../../server/src/modules/platform-admin/remote-admin.ts";
import { migrationsUpTo, type MigrationSubset } from "./support/migration-subset.ts";
import { iamCatalog } from "./support/mfa-operation-proofs-cases.ts";
import { ACCOUNT_PASSWORD, ADMIN_TARGET, openRemoteAdminHarness, type RemoteAdminHarness, type RunOptions } from "./support/remote-admin-harness.ts";
import { migrationsLogger, openSessionDbHarness, sqlState, waitForLockWaiters, type SessionDbHarness } from "./support/session-db.ts";
import { resolveTestDatabaseUrl } from "./support/test-database.ts";

/**
 * Recuperação administrativa do MFA (normal e emergencial) e segundo administrador, no PostgreSQL REAL, em bancos
 * TEMPORÁRIOS: comando, prova do emissor, trilha, efeitos, primeiro acesso e login seguintes, corridas, rollback e o que o
 * banco recusa por conta própria. Os casos seguem uma história: cada um parte do estado deixado pelo anterior.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
// Cada caso executa vários comandos completos, com Argon2 de production.
vi.setConfig({ testTimeout: 30_000 });
const OPERATOR = "Operadora Fictícia da Silva";
const REASON = "Celular perdido; chamado fictício 123";
const REQUESTER = "Solicitante Fictício de Souza";
const IDENTITY = "Ligação para o telefone do contrato, em 27/12/2026";

interface Admin {
  id: string;
  email: string;
  secret: Buffer;
  recoveryCodes: readonly string[];
}

describe.skipIf(resolution.status === "absent")("recuperação administrativa do MFA e segundo administrador (integração, banco temporário)", () => {
  let h: SessionDbHarness;
  let a: RemoteAdminHarness;
  const tag = Date.now();
  const email = (name: string) => `${name}-${tag}@exemplo.test`;
  let chief: Admin;
  let second: Admin;
  let owner: Admin;

  beforeAll(async () => {
    h = await openSessionDbHarness(resolution, "mfbe");
    a = openRemoteAdminHarness(h);
  }, 60_000);
  afterAll(async () => {
    await a?.close();
    await h?.close();
  });

  const phrase = (command: "reset-mfa" | "create-platform-admin", subject: string) => confirmationPhrase(command, ADMIN_TARGET, subject);
  /** O limite de senhas (10 em 15 min, o mesmo do login) tem caso próprio; os demais não podem esbarrar nele. */
  const clearLoginCounters = () => h.owner.query("DELETE FROM iam.auth_attempts WHERE scope IN ('login_email', 'login_ip')");
  /** Prova do emissor: senha e código do passo atual, com o passo anterior liberado para não esperar 30 s. */
  const proof = async (issuer: Admin) => {
    await clearLoginCounters();
    await a.rewindTotp(issuer.id);
    return [ACCOUNT_PASSWORD, await a.codeAt(issuer.secret)];
  };
  const reset = async (target: Admin, issuer: Admin, options: RunOptions & { proof?: readonly string[] } = {}) =>
    a.run(["reset-mfa", "--email", target.email, "--issued-by", issuer.email], [OPERATOR, REASON, phrase("reset-mfa", target.email), ...(options.proof ?? (await proof(issuer)))], options);
  const emergency = (target: { email: string }, options: RunOptions = {}, answers?: readonly string[]) =>
    a.run(["reset-mfa", "--email", target.email, "--emergency"], answers ?? [OPERATOR, REASON, REQUESTER, IDENTITY, phrase("reset-mfa", `EMERGENCIA ${target.email}`)], options);
  const grant = async (target: string, issuer: Admin, options: RunOptions & { proof?: readonly string[] } = {}) =>
    a.run(
      ["create-platform-admin", "--email", target, "--issued-by", issuer.email],
      [OPERATOR, REASON, phrase("create-platform-admin", target), ACCOUNT_PASSWORD, ACCOUNT_PASSWORD, ...(options.proof ?? (await proof(issuer)))],
      options,
    );

  const idOf = async (address: string) => (await h.owner.query<{ id: string }>("SELECT id::text FROM iam.accounts WHERE email = $1", [address])).rows[0]?.id;
  const enrolled = async (address: string, code: string): Promise<Admin> => {
    const result = await a.enroll(address, code);
    if (!result.ok) throw new Error(`primeiro acesso recusado: ${JSON.stringify(result.result)}`);
    return { id: (await idOf(address))!, email: address, secret: result.secret, recoveryCodes: result.recoveryCodes };
  };
  const trail = async (limit: number) =>
    (
      await h.owner.query(
        `SELECT * FROM (SELECT operation, mode, outcome, refusal_code, target_account_id::text AS target, issued_by_account_id::text AS issuer, executed_by, requested_by, identity_check, reason, created_at
           FROM iam.admin_operations ORDER BY created_at DESC LIMIT $1) t ORDER BY created_at`,
        [limit],
      )
    ).rows.map(({ created_at: _createdAt, ...row }) => row);
  const trailSize = async () => (await h.owner.query("SELECT 1 FROM iam.admin_operations")).rows.length;
  const eventsOf = async (accountId: string) =>
    (await h.owner.query<{ event: string }>("SELECT event FROM iam.auth_events WHERE account_id = $1 ORDER BY created_at, event", [accountId])).rows.map((row) => row.event);
  const stateOf = async (accountId: string) =>
    (
      await h.owner.query(
        `SELECT (SELECT COALESCE(json_agg(status ORDER BY created_at), '[]') FROM iam.mfa_totp_factors WHERE account_id = $1) AS factors,
                (SELECT count(*)::int FROM iam.mfa_recovery_codes WHERE account_id = $1 AND used_at IS NULL AND revoked_at IS NULL) AS codes,
                (SELECT count(*)::int FROM iam.sessions WHERE account_id = $1 AND revoked_at IS NULL) AS sessions,
                (SELECT count(*)::int FROM iam.mfa_challenges WHERE account_id = $1 AND consumed_at IS NULL AND closed_at IS NULL) AS challenges,
                (SELECT count(*)::int FROM iam.mfa_bootstrap_authorizations WHERE account_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL) AS authorizations`,
        [accountId],
      )
    ).rows[0];
  /** Linhas inteiras do que a operação altera, em toda a base: um rollback não pode deixar nada diferente. */
  const everything = async () =>
    (
      await h.owner.query(
        `SELECT json_build_object(${["accounts", "platform_admins:account_id", "mfa_bootstrap_authorizations", "mfa_challenges", "mfa_totp_factors", "mfa_recovery_codes", "sessions", "auth_events"]
          .map((item) => item.split(":"))
          .map(([table, key = "id"]) => `'${table}', (SELECT COALESCE(json_agg(to_jsonb(t) ORDER BY t.${key}), '[]') FROM iam.${table} t)`)
          .join(", ")}) AS v`,
      )
    ).rows[0].v;
  const pendingLogin = async (address: string) => {
    const result = await a.login(address);
    if (result.ok || result.kind !== "mfa_required") throw new Error(`esperado desafio de MFA: ${JSON.stringify(result)}`);
    return result.challenge.token.reveal();
  };

  it("primeiro administrador: criado sem emissor, com primeiro acesso e login com MFA, como antes", async () => {
    const address = email("chefe");
    expect((await a.run(["create-platform-admin", "--email", address], [confirmationPhrase("create-platform-admin", ADMIN_TARGET), ACCOUNT_PASSWORD, ACCOUNT_PASSWORD])).error).toBeUndefined();
    const issued = await a.run(["issue-mfa-bootstrap", "--email", address], [confirmationPhrase("issue-mfa-bootstrap", ADMIN_TARGET)]);
    expect(issued.error).toBeUndefined();
    chief = await enrolled(address, issued.code!);
    expect(await a.verifyTotp(await pendingLogin(address), await a.codeAt(chief.secret, 1))).toMatchObject({ ok: true });
    expect(await trailSize()).toBe(0);
  });

  it("emergência: único administrador com MFA é recuperado; tudo encerrado, trilha própria e novo primeiro acesso", async () => {
    // Situação completa: sessão aberta e login parado no desafio.
    const waiting = await pendingLogin(chief.email);
    await a.openSession(chief.id);
    expect(await stateOf(chief.id)).toEqual({ factors: ["active"], codes: 10, sessions: 2, challenges: 1, authorizations: 0 });

    const result = await emergency(chief);
    expect(result.error).toBeUndefined();
    expect(result.left).toEqual([]);
    expect(result.text).toContain("o sistema NÃO verifica a identidade");
    expect(result.text).toContain("Códigos de recuperação invalidados: 10. Sessões encerradas: 2.");
    expect(await stateOf(chief.id)).toEqual({ factors: ["disabled"], codes: 0, sessions: 0, challenges: 0, authorizations: 1 });
    const common = { operation: "mfa_reset", mode: "emergency", refusal_code: null, target: chief.id, issuer: null, executed_by: OPERATOR, requested_by: REQUESTER, identity_check: IDENTITY, reason: REASON };
    expect(await trail(5)).toEqual([{ ...common, outcome: "started" }, { ...common, outcome: "completed" }]);
    expect((await eventsOf(chief.id)).filter((event) => event === "mfa_disabled")).toHaveLength(1);
    expect((await h.owner.query("SELECT DISTINCT revoked_reason FROM iam.sessions WHERE account_id = $1", [chief.id])).rows).toEqual([{ revoked_reason: "mfa_changed" }]);

    // Nada do que valia antes serve: o desafio aberto, o código do autenticador antigo e os códigos de recuperação.
    expect(await a.verifyTotp(waiting, await a.codeAt(chief.secret, 1))).toMatchObject({ ok: false });
    expect(await a.verifyRecovery(waiting, chief.recoveryCodes[0]!)).toMatchObject({ ok: false });
    expect((await a.login(chief.email)).ok).toBe(false);
    expect((await stateOf(chief.id)).sessions).toBe(0);

    chief = await enrolled(chief.email, result.code!);
    expect(await a.verifyTotp(await pendingLogin(chief.email), await a.codeAt(chief.secret, 1))).toMatchObject({ ok: true });
    expect(await stateOf(chief.id)).toMatchObject({ factors: ["disabled", "active"], codes: 10, sessions: 1, authorizations: 0 });
  });

  it("segundo administrador: outro autoriza com senha e MFA; só entra depois do primeiro acesso com MFA", async () => {
    const address = email("segundo");
    const result = await grant(address, chief);
    expect(result.error).toBeUndefined();
    const id = (await idOf(address))!;
    expect((await h.owner.query("SELECT status, granted_by::text FROM iam.platform_admins WHERE account_id = $1", [id])).rows).toEqual([{ status: "active", granted_by: chief.id }]);
    const common = { operation: "platform_admin_grant", mode: "standard", refusal_code: null, target: id, issuer: chief.id, executed_by: OPERATOR, requested_by: null, identity_check: null, reason: REASON };
    expect(await trail(2)).toEqual([{ ...common, outcome: "started" }, { ...common, outcome: "completed" }]);
    expect(await eventsOf(id)).toEqual(["mfa_bootstrap_issued", "platform_admin_granted"]);

    // Antes do cadastro, a senha certa não abre sessão.
    const early = await a.login(address);
    expect(early.ok).toBe(false);
    expect(early).not.toMatchObject({ kind: "mfa_required" });
    expect((await stateOf(id)).sessions).toBe(0);
    // Nem pode autorizar nada.
    const refused = await a.run(["issue-mfa-bootstrap", "--email", chief.email, "--issued-by", address], [confirmationPhrase("issue-mfa-bootstrap", ADMIN_TARGET), ACCOUNT_PASSWORD]);
    expect(refused.error!.message).toContain("--issued-by precisa ser um administrador ativo");

    second = await enrolled(address, result.code!);
    expect(await a.verifyTotp(await pendingLogin(address), await a.codeAt(second.secret, 1))).toMatchObject({ ok: true });
  });

  it("emergência recusada enquanto outro administrador tem MFA; a recusa fica na trilha e nada muda", async () => {
    const before = await everything();
    const result = await emergency(second, {}, [OPERATOR, REASON]);
    expect(result.error).toBeInstanceOf(AdminRefusedError);
    expect(result.error!.message).toContain("--issued-by");
    expect(await trail(1)).toMatchObject([{ mode: "emergency", outcome: "refused", refusal_code: "administrator_available", target: second.id, executed_by: OPERATOR }]);
    expect(await everything()).toEqual(before);
  });

  describe("prova de quem autoriza", () => {
    let before: unknown;
    beforeEach(async () => {
      before = await everything();
    });
    const refusedWith = async (result: Awaited<ReturnType<typeof reset>>, code: string) => {
      expect(result.error).toBeInstanceOf(AdminRefusedError);
      expect(result.code).toBeUndefined();
      const [last] = await trail(1);
      expect(last).toMatchObject({ outcome: "refused", refusal_code: code });
      return last;
    };

    it("senha errada: recusada antes do código, com a falha contada e auditada", async () => {
      await refusedWith(await reset(second, chief, { proof: ["Senha-Errada-1"] }), "issuer_proof_invalid");
      expect(await stateOf(second.id)).toMatchObject({ factors: ["active"], codes: 10 });
      expect((await eventsOf(chief.id)).at(-1)).toBe("login_failed");
      // O mesmo limite do login: na 11ª tentativa da janela nem a senha certa é conferida.
      await clearLoginCounters();
      for (let attempt = 0; attempt < 10; attempt++) await reset(second, chief, { proof: ["Senha-Errada-1"] });
      await refusedWith(await reset(second, chief, { proof: [ACCOUNT_PASSWORD] }), "issuer_rate_limited");
      expect(await stateOf(second.id)).toMatchObject({ factors: ["active"], codes: 10 });
      await clearLoginCounters();
    });

    it("código errado, já usado ou de recuperação: recusados; só o contador e a auditoria do emissor ficam", async () => {
      await a.rewindTotp(chief.id);
      const used = await a.codeAt(chief.secret);
      for (const code of [await a.wrongCode(chief.secret), chief.recoveryCodes[0]!]) {
        const row = await refusedWith(await reset(second, chief, { proof: [ACCOUNT_PASSWORD, code] }), "issuer_proof_invalid");
        expect(row).toMatchObject({ target: second.id, issuer: chief.id });
        expect(await stateOf(second.id)).toMatchObject({ factors: ["active"], codes: 10, authorizations: 0 });
      }
      expect((await stateOf(chief.id)).codes).toBe(10); // o código de recuperação não foi gasto
      // Um uso certo consome o passo: o mesmo código não autoriza de novo.
      const target = email("terceiro");
      expect((await grant(target, chief, { proof: [ACCOUNT_PASSWORD, used] })).error).toBeUndefined();
      await refusedWith(await reset(second, chief, { proof: [ACCOUNT_PASSWORD, used] }), "issuer_proof_invalid");
      expect(await stateOf(second.id)).toMatchObject({ factors: ["active"], codes: 10 });
    });

    it("confirmação errada, texto inválido ou emissor perdendo o acesso durante a digitação: nada muda", async () => {
      const wrongPhrase = await a.run(["reset-mfa", "--email", second.email, "--issued-by", chief.email], [OPERATOR, REASON, "sim"]);
      await refusedWith(wrongPhrase, "not_confirmed");
      await refusedWith(await a.run(["reset-mfa", "--email", second.email, "--issued-by", chief.email], [OPERATOR, "curto"]), "invalid_operator_input");
      expect(await everything()).toEqual(before);

      const revoked = await reset(second, chief, {
        before: async (sql) => {
          if (sql === "BEGIN") await h.owner.query("UPDATE iam.platform_admins SET status = 'revoked', revoked_at = now() WHERE account_id = $1", [chief.id]);
        },
      });
      await refusedWith(revoked, "issuer_not_authorized");
      await h.owner.query("UPDATE iam.platform_admins SET status = 'active', revoked_at = NULL WHERE account_id = $1", [chief.id]);
      expect(await stateOf(second.id)).toMatchObject({ factors: ["active"], codes: 10, authorizations: 0 });
    });

    it("sem as chaves da API: recusado antes de conectar; com chaves erradas: recusado sem alterar nada", async () => {
      const size = await trailSize();
      const { MFA_ENCRYPTION_KEYS: _keys, MFA_ENCRYPTION_KEY_VERSION: _version, AUTH_RATE_LIMIT_HMAC_KEY: _hmac, ...bare } = a.env;
      const missing = await a.run(["reset-mfa", "--email", second.email, "--issued-by", chief.email], [], { env: bare });
      expect(missing.error!.message).toContain("MFA_ENCRYPTION_KEYS");
      expect(await trailSize()).toBe(size);
      const wrong = await reset(second, chief, { env: { ...a.env, MFA_ENCRYPTION_KEYS: `1:${randomBytes(32).toString("base64url")}` } });
      await refusedWith(wrong, "issuer_keys_mismatch");
      expect(await stateOf(second.id)).toMatchObject({ factors: ["active"], codes: 10 });
    });
  });

  it("empresa: SUPER_ADMIN com MFA também é recuperado, mas não autoriza recuperação", async () => {
    const address = email("dona");
    const created = await a.run(["create-tenant", "--name", `Vistorias ${tag}`, "--status", "active", "--admin-email", address], [confirmationPhrase("create-tenant", ADMIN_TARGET), ACCOUNT_PASSWORD, ACCOUNT_PASSWORD]);
    expect(created.error).toBeUndefined();
    const issued = await a.run(["issue-mfa-bootstrap", "--email", address, "--issued-by", chief.email], [confirmationPhrase("issue-mfa-bootstrap", ADMIN_TARGET), ...(await proof(chief))]);
    expect(issued.error).toBeUndefined();
    owner = await enrolled(address, issued.code!);

    const refused = await reset(second, owner, { proof: [ACCOUNT_PASSWORD] });
    expect(refused.error!.message).toContain("--issued-by precisa ser um administrador ativo da plataforma");
    expect(await trail(1)).toMatchObject([{ outcome: "refused", refusal_code: "issuer_not_authorized" }]);

    const result = await reset(owner, chief);
    expect(result.error).toBeUndefined();
    owner = await enrolled(address, result.code!);
    expect(await a.verifyTotp(await pendingLogin(address), await a.codeAt(owner.secret, 1))).toMatchObject({ ok: true });
  });

  it("alvos recusados: conta inexistente, sem papel administrativo ou sem MFA", async () => {
    await h.owner.query("INSERT INTO iam.accounts (id, email) VALUES (gen_random_uuid(), $1)", [email("comum")]);
    for (const [address, code] of [[email("ninguem"), "target_not_found"], [email("comum"), "target_not_eligible"], [email("terceiro"), "target_not_eligible"]] as const) {
      const result = await a.run(["reset-mfa", "--email", address, "--issued-by", chief.email], [OPERATOR, REASON]);
      expect(result.error).toBeInstanceOf(AdminRefusedError);
      expect(await trail(1), address).toMatchObject([{ outcome: "refused", refusal_code: code }]);
    }
  });

  it("falha em CADA instrução da recuperação normal: rollback integral, sem código exibido, e a falha fica na trilha", async () => {
    await pendingLogin(second.email);
    await a.openSession(second.id);
    const statements: string[] = [];
    let inside = false;
    const watch = (sql: string) => {
      if (sql === "BEGIN") inside = true;
      else if (inside && !statements.includes(sql)) statements.push(sql);
    };
    // Primeira passada: a falha só no COMMIT revela a lista das instruções.
    const before = async () => {
      await a.rewindTotp(chief.id);
      return everything();
    };
    let state = await before();
    const probe = await reset(second, chief, {
      before: (sql) => {
        watch(sql);
        if (sql === "COMMIT") throw Object.assign(new Error("simulada"), { code: "40001" });
      },
    });
    expect(probe.error!.message).toContain("nada foi gravado");
    expect(await everything()).toEqual(state);
    const failing = statements.filter((sql) => sql !== "COMMIT" && sql !== "ROLLBACK" && !(sql === RECORD_ADMIN_OPERATION_SQL));
    expect(failing.length).toBeGreaterThan(10);
    for (const statement of failing) {
      state = await before();
      let began = false;
      const result = await reset(second, chief, {
        before: (sql) => {
          if (sql === "BEGIN") began = true;
          if (began && sql === statement) throw Object.assign(new Error("simulada"), { code: "57014" });
        },
      });
      expect(result.error, statement).toBeInstanceOf(AdminRefusedError);
      expect(result.code, statement).toBeUndefined();
      expect(await everything(), statement).toEqual(state);
      expect(await trail(2), statement).toMatchObject([{ outcome: "started" }, { outcome: "failed", refusal_code: "unexpected_error" }]);
    }
  }, 60_000);

  it("corrida: duas recuperações ao mesmo tempo → uma só; login em andamento espera e perde", async () => {
    const answers = [OPERATOR, REASON, phrase("reset-mfa", second.email), ...(await proof(chief))];
    const argv = ["reset-mfa", "--email", second.email, "--issued-by", chief.email];
    const token = await pendingLogin(second.email);
    const loginCode = await a.codeAt(second.secret, 1);
    let verifying: ReturnType<RemoteAdminHarness["verifyTotp"]> | undefined;
    let concurrent: Awaited<ReturnType<RemoteAdminHarness["run"]>> | undefined;
    const result = await a.run(argv, answers, {
      before: async (sql) => {
        if (sql !== DISABLE_ACCOUNT_FACTORS_SQL) return;
        concurrent = await a.run(argv, []);
        verifying = a.verifyTotp(token, loginCode);
        await waitForLockWaiters(h.owner, 1);
      },
    });
    expect(result.error).toBeUndefined();
    expect(concurrent!.error!.message).toContain("em andamento");
    expect(await verifying).toMatchObject({ ok: false });
    expect(await stateOf(second.id)).toEqual({ factors: ["disabled"], codes: 0, sessions: 0, challenges: 0, authorizations: 1 });
    // Repetir não encontra mais o que recuperar: a primeira autorização continua valendo.
    const again = await a.run(argv, [OPERATOR, REASON]);
    expect(again.error).toBeInstanceOf(AdminRefusedError);
    second = await enrolled(second.email, result.code!);
  });

  it("corrida: login que chega primeiro termina, e a recuperação encerra a sessão que ele abriu", async () => {
    const token = await pendingLogin(second.email);
    const blocker = new pg.Client(h.temp.clientConfig);
    await blocker.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM iam.mfa_totp_factors WHERE account_id = $1 AND status = 'active' FOR UPDATE", [second.id]);
      const verifying = a.verifyTotp(token, await a.codeAt(second.secret, 1));
      await waitForLockWaiters(h.owner, 1);
      const resetting = reset(second, chief, { proof: await (async () => [ACCOUNT_PASSWORD, await a.codeAt(chief.secret, 1)])() });
      await waitForLockWaiters(h.owner, 2);
      await blocker.query("COMMIT");
      expect(await verifying).toMatchObject({ ok: true });
      const result = await resetting;
      expect(result.error).toBeUndefined();
      expect(await stateOf(second.id)).toMatchObject({ sessions: 0, authorizations: 1, codes: 0 });
      second = await enrolled(second.email, result.code!);
    } finally {
      await blocker.end();
    }
  });

  it("emergência: outro administrador ativa o MFA durante a digitação → recusada; com as tabelas travadas, ele espera", async () => {
    // Só um administrador com MFA: o segundo volta a "sem MFA", com autorização emitida pelo primeiro.
    const pending = await reset(second, chief);
    expect(pending.error).toBeUndefined();
    let enrolling: Promise<Admin> | undefined;
    const late = await emergency(chief, {
      before: async (sql) => {
        if (sql === "BEGIN" && !enrolling) {
          enrolling = enrolled(second.email, pending.code!);
          second = await enrolling;
        }
      },
    });
    expect(late.error!.message).toContain("existe outro administrador");
    expect(await trail(2)).toMatchObject([{ outcome: "started", mode: "emergency" }, { outcome: "refused", refusal_code: "administrator_available" }]);
    expect(await stateOf(chief.id)).toMatchObject({ codes: 10, authorizations: 0 });

    // De novo sem MFA no segundo; agora a ativação tenta entrar DEPOIS da conferência final.
    const again = await reset(second, chief);
    expect(again.error).toBeUndefined();
    let activating: Promise<unknown> | undefined;
    let locked = false;
    const result = await emergency(chief, {
      before: async (sql) => {
        if (sql === LOCK_MFA_FACTORS_SQL) locked = true;
        else if (locked && !activating && sql === RECORD_ADMIN_OPERATION_SQL) {
          activating = a.enroll(second.email, again.code!);
          activating.catch(() => undefined);
          await waitForLockWaiters(h.owner, 1);
        }
      },
    });
    expect(result.error).toBeUndefined();
    await activating;
    expect(await trail(1)).toMatchObject([{ outcome: "completed", mode: "emergency", target: chief.id }]);
    chief = await enrolled(chief.email, result.code!);
    const state = await stateOf(second.id);
    if (state.factors.at(-1) !== "active") second = await enrolled(second.email, again.code!);
    else {
      await a.rewindTotp(chief.id);
      const recovered = await reset(second, chief);
      expect(recovered.error).toBeUndefined();
      second = await enrolled(second.email, recovered.code!);
    }
  });

  it("emergência com autorização anterior emitida por administrador: ela é revogada na mesma operação", async () => {
    // Situação rara: MFA ativo e uma autorização antiga aberta, de outro administrador. Preparada pelo dono, sem gatilhos.
    await h.owner.query("UPDATE iam.platform_admins SET status = 'revoked', revoked_at = now() WHERE account_id = $1", [second.id]);
    await h.owner.query("ALTER TABLE iam.mfa_bootstrap_authorizations DISABLE TRIGGER USER");
    try {
      await h.owner.query("INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, issued_by_account_id, origin, expires_at) VALUES ($1, $2, $3, 'administrator', now() + interval '1 hour')", [chief.id, randomBytes(32), second.id]);
    } finally {
      await h.owner.query("ALTER TABLE iam.mfa_bootstrap_authorizations ENABLE TRIGGER USER");
    }
    // Fora da recuperação, revogar sem autor continua recusado.
    expect(await sqlState(h.owner, "UPDATE iam.mfa_bootstrap_authorizations SET revoked_at = now() WHERE account_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL", [chief.id])).toBe("23514");
    const result = await emergency(chief);
    expect(result.error).toBeUndefined();
    expect(await stateOf(chief.id)).toMatchObject({ authorizations: 1, codes: 0, sessions: 0 });
    chief = await enrolled(chief.email, result.code!);
    await h.owner.query("UPDATE iam.platform_admins SET status = 'active', revoked_at = NULL WHERE account_id = $1", [second.id]);
  });

  describe("o banco como autoridade, sem o comando", () => {
    const RECORD = (outcome: string, mode: string, target: string, issuer: string | null) => [
      "00000000-0000-4000-8000-000000000001", "mfa_reset", mode, outcome, null, target, issuer, OPERATOR, mode === "emergency" ? REQUESTER : null, mode === "emergency" ? IDENTITY : null, REASON,
    ];
    /** Transação do dono, sempre desfeita se algo falhar. */
    const inOwner = async (work: () => Promise<unknown>) => {
      await h.owner.query("BEGIN");
      try {
        await work();
        await h.owner.query("COMMIT");
        return "ok";
      } catch (error) {
        await h.owner.query("ROLLBACK");
        return (error as { code?: string }).code ?? String(error);
      }
    };

    it("'completed' exige a prova do emissor nesta transação, outro emissor e todos os efeitos", async () => {
      const before = await everything();
      const size = await trailSize();
      // Só o identificador do emissor não basta, mesmo sendo administrador com MFA.
      expect(await sqlState(h.owner, RECORD_ADMIN_OPERATION_SQL, RECORD("completed", "standard", second.id, chief.id))).toBe("23514");
      expect(await sqlState(h.owner, RECORD_ADMIN_OPERATION_SQL, RECORD("completed", "standard", chief.id, chief.id))).toBe("23514");
      expect(await sqlState(h.owner, RECORD_ADMIN_OPERATION_SQL, RECORD("completed", "standard", second.id, null))).toBe("23514");
      expect(await sqlState(h.owner, RECORD_ADMIN_OPERATION_SQL, RECORD("completed", "emergency", second.id, null))).toBe("23514");
      // Com o passo consumido, mas sem os efeitos: o COMMIT é recusado e nem o passo fica.
      const step = "UPDATE iam.mfa_totp_factors SET last_used_step = last_used_step + 1 WHERE account_id = $1 AND status = 'active'";
      expect(
        await inOwner(async () => {
          await h.owner.query(step, [chief.id]);
          await h.owner.query(RECORD_ADMIN_OPERATION_SQL, RECORD("completed", "standard", second.id, chief.id));
        }),
      ).toBe("23514");
      expect(
        await inOwner(async () => {
          await h.owner.query(step, [chief.id]);
          await h.owner.query(RECORD_ADMIN_OPERATION_SQL, RECORD("completed", "standard", second.id, chief.id));
          await h.owner.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE account_id = $1 AND status = 'active'", [second.id]);
        }),
      ).toBe("23514");
      expect(await everything()).toEqual(before);
      expect(await trailSize()).toBe(size);
    });

    it("trilha: só acréscimo, nem para o dono; transação e horário vêm do banco; a API e a limpeza não a alcançam", async () => {
      for (const sql of ["UPDATE iam.admin_operations SET reason = 'motivo trocado depois'", "DELETE FROM iam.admin_operations", "TRUNCATE iam.admin_operations"]) {
        expect(await sqlState(h.owner, sql), sql).toBe("42501");
      }
      const cleanup = new pg.Client({ ...h.temp.clientConfig, options: "-c role=torres_auth_maintenance" });
      await cleanup.connect();
      try {
        for (const client of [h.runtime, cleanup]) {
          for (const sql of ["SELECT 1 FROM iam.admin_operations", "DELETE FROM iam.admin_operations", "UPDATE iam.admin_operations SET reason = NULL", "INSERT INTO iam.admin_operations (operation) VALUES ('mfa_reset')"]) {
            expect(await sqlState(client, sql), sql).toBe("42501");
          }
        }
      } finally {
        await cleanup.end();
      }
      const grants = await h.owner.query("SELECT DISTINCT grantee FROM information_schema.role_table_grants WHERE table_schema = 'iam' AND table_name = 'admin_operations' AND grantee <> current_user");
      expect(grants.rows).toEqual([]);
      await h.owner.query("BEGIN");
      await h.owner.query("INSERT INTO iam.admin_operations (operation_id, operation, mode, outcome, refusal_code, executed_by, transaction_id, created_at) VALUES (gen_random_uuid(), 'mfa_reset', 'standard', 'refused', 'teste_direto', 'Operadora', '1'::xid8, '2000-01-01')");
      const row = await h.owner.query("SELECT transaction_id = pg_current_xact_id() AS mine, created_at > now() - interval '1 minute' AS recent FROM iam.admin_operations WHERE refusal_code = 'teste_direto'");
      await h.owner.query("ROLLBACK");
      expect(row.rows).toEqual([{ mine: true, recent: true }]);
    });

    it("API: não desativa fator ativo, não encerra desafio válido, não emite autorização e não simula uma recuperação", async () => {
      await pendingLogin(second.email);
      const before = await everything();
      expect(await sqlState(h.runtime, "UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE account_id = $1 AND status = 'active'", [second.id])).toBe("42501");
      expect(await sqlState(h.runtime, "UPDATE iam.mfa_challenges SET closed_at = now() WHERE account_id = $1 AND consumed_at IS NULL AND closed_at IS NULL", [second.id])).toBe("23514");
      expect(await sqlState(h.owner, "UPDATE iam.mfa_challenges SET closed_at = now() WHERE account_id = $1 AND consumed_at IS NULL AND closed_at IS NULL", [second.id])).toBe("23514");
      expect(await sqlState(h.runtime, "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash) VALUES ($1, $2)", [second.id, randomBytes(32)])).toBe("42501");
      expect((await h.runtime.query("SELECT iam.mfa_reset_in_progress($1) AS v", [second.id])).rows).toEqual([{ v: false }]);
      expect(await everything()).toEqual(before);
    });
  });

  it("nada sigiloso no banco: senha, códigos de recuperação e código de autorização não aparecem na trilha nem na auditoria", async () => {
    const result = await reset(second, chief);
    expect(result.error).toBeUndefined();
    const dump = JSON.stringify([(await h.owner.query("SELECT * FROM iam.admin_operations")).rows, await everything()]);
    for (const secret of [ACCOUNT_PASSWORD, "Senha-Errada-1", result.code!, ...second.recoveryCodes, second.secret.toString("hex")]) expect(dump).not.toContain(secret);
    expect(result.text).not.toContain(ACCOUNT_PASSWORD);
    expect(result.text.split(result.code!)).toHaveLength(2);
    // E-mail não entra na trilha: só os ids.
    expect(JSON.stringify((await h.owner.query("SELECT * FROM iam.admin_operations")).rows)).not.toContain("@");
    second = await enrolled(second.email, result.code!);
  });

  it("5 códigos errados bloqueiam o emissor no terminal e na API; o bloqueio de 24 h não é apagado pela recuperação", async () => {
    await h.owner.query("ALTER TABLE iam.auth_attempts DISABLE TRIGGER USER");
    await h.owner.query("DELETE FROM iam.auth_attempts");
    await h.owner.query("ALTER TABLE iam.auth_attempts ENABLE TRIGGER USER");
    for (let attempt = 0; attempt < 5; attempt++) {
      expect((await reset(chief, second, { proof: [ACCOUNT_PASSWORD, await a.wrongCode(second.secret)] })).error).toBeInstanceOf(AdminRefusedError);
    }
    expect((await eventsOf(second.id)).filter((event) => event === "mfa_lockout")).toHaveLength(1);
    expect((await reset(chief, second)).error!.message).toContain("muitas tentativas");
    expect(await trail(1)).toMatchObject([{ outcome: "refused", refusal_code: "issuer_rate_limited" }]);
    expect(await stateOf(chief.id)).toMatchObject({ codes: 10, authorizations: 0 });
    // Mesma conta, na API: nem o código certo passa.
    const login = await a.login(second.email);
    const blocked = login.ok || login.kind !== "mfa_required" ? login : await a.verifyTotp(login.challenge.token.reveal(), await a.codeAt(second.secret, 1));
    expect(blocked.ok).toBe(false);
    // A recuperação de quem está bloqueado não zera o contador.
    expect((await reset(second, chief)).error).toBeUndefined();
    const key = a.attemptKeys.mfaAccount(second.id);
    expect((await h.owner.query("SELECT attempt_count FROM iam.auth_attempts WHERE scope = 'mfa_account' AND key_hash = $1", [key])).rows).toEqual([{ attempt_count: 5 }]);
    expect(await sqlState(h.owner, "DELETE FROM iam.auth_attempts WHERE key_hash = $1", [key])).toBe("42501");
  });
});

describe.skipIf(resolution.status === "absent")("migrations da recuperação e da retenção: Up, Down, Up (integração, banco temporário)", () => {
  let before: MigrationSubset;
  let full: MigrationSubset;
  let h: SessionDbHarness;
  beforeAll(async () => {
    before = await migrationsUpTo("audit-mfa-bootstrap-consumption");
    full = await migrationsUpTo("enforce-mfa-reset-retention");
    h = await openSessionDbHarness(resolution, "mfbe", { migrationsDir: before.dir });
  }, 60_000);
  afterAll(async () => {
    await h?.close();
    await before?.remove();
    await full?.remove();
  });
  const up = () => runMigrations({ config: h.config.database, direction: "up", logger: migrationsLogger, dir: full.dir });
  const down = (count = 1) => runMigrations({ config: h.config.database, direction: "down", count, logger: migrationsLogger, dir: full.dir });

  it("Down devolve o catálogo exato (funções, gatilhos, restrições e privilégios); o segundo Up repete o primeiro", async () => {
    const original = await iamCatalog(h.owner);
    await up();
    const applied = await iamCatalog(h.owner);
    expect(applied.privileges.filter((item) => !original.privileges.includes(item) && !/torres_owner|torres_test/.test(item))).toEqual([]);
    await down(2);
    expect(await iamCatalog(h.owner)).toEqual(original);
    await up();
    expect(await iamCatalog(h.owner)).toEqual(applied);
  }, 60_000);

  it("Down recusa apagar a trilha, e nada muda", async () => {
    await h.owner.query("INSERT INTO iam.admin_operations (operation_id, operation, mode, outcome, refusal_code, executed_by, transaction_id, created_at) VALUES (gen_random_uuid(), 'mfa_reset', 'standard', 'refused', 'teste_direto', 'Operadora', '1'::xid8, now())");
    await down(); // a retenção sai normalmente
    const catalog = await iamCatalog(h.owner);
    await expect(down()).rejects.toThrow();
    expect(await iamCatalog(h.owner)).toEqual(catalog);
    expect((await h.owner.query("SELECT 1 FROM iam.admin_operations")).rows).toHaveLength(1);
    await up();
  }, 60_000);
});
