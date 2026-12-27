import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { RuntimeRoleRejectedError, verifyRuntimeDatabaseRole } from "../../server/src/infra/database/runtime-role-guard.ts";
import { CURRENT_SESSION_URL, LOGIN_URL, LOGOUT_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { prepareApi } from "../../server/src/startup.ts";
import { buildSeedPlan, executeSeedPlan, parseSeedArgs } from "../../server/scripts/seed-dev-account-core.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.5.1 — papel de EXECUÇÃO da API no PostgreSQL REAL, só em banco TEMPORÁRIO `torres_rroletest_<aleatório>`
 * (nunca torres_dev), removido ao final. Usa o runner e a credencial de teste de sempre
 * (TORRES_TEST_DATABASE_URL): nenhuma credencial nova.
 *
 * Como o papel restrito é exercitado com UMA credencial só: o papel de teste executa as migrations (fica
 * dono de tudo, como o papel de migrations em produção) e a conexão "de execução" deste teste entra com o
 * mesmo login e `options=-c role=torres_runtime`, ou seja, `current_user = torres_runtime`. Privilégios e
 * RLS são avaliados pelo `current_user`, então as consultas da API rodam EXATAMENTE com o que a migration
 * grant-runtime-role-privileges concedeu. Essa conexão é, de propósito, recusada pela verificação de
 * inicialização (`role_switched`: com troca de papel, `SET ROLE NONE` volta ao papel de login, dono das
 * tabelas; `RESET ROLE` não, porque volta ao papel das opções de conexão), e o teste prova também isso.
 * Em produção a API entra direto com um papel de login membro de torres_runtime.
 *
 * Pré-condições (provisionamento manual, docs/backend-database-roles.md, seção "Testes de integração"):
 * - o papel de grupo torres_runtime existe (NOLOGIN, sem atributos administrativos);
 * - o papel de teste é membro de torres_runtime com permissão de SET (`GRANT torres_runtime TO <papel de teste>`).
 * Sem elas a suíte FALHA (não pula): a P1.5.1 só está comprovada com elas.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const RUNTIME_GROUP = "torres_runtime";
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const pinoLike = { error: () => undefined, warn: () => undefined, info: () => undefined } as never;
/** Chave HMAC FICTÍCIA de teste. */
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtcGFwZWwtcDE1MS1ydW50aW1lAA";
const ORIGIN = "http://localhost:3000";
const COOKIE = "torres_vistoria_sid";
const PASSWORD = "Senha-Papel-Runtime-Ficticia-123";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
/** Id público da sessão de cada cookie: toda escrita de vistoria precisa declará-lo. */
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...write, cookie, "x-torres-session": sessionIds.get(cookie)! });
const sink = { write: () => undefined };
/** Opção de conexão que torna torres_runtime o papel efetivo (current_user) desde o início da sessão. */
const RUNTIME_ROLE_OPTION = `options=${encodeURIComponent(`-c role=${RUNTIME_GROUP}`)}`;

const baseEnv = (databaseUrl: string) => ({
  NODE_ENV: "test",
  DATABASE_URL: databaseUrl,
  DATABASE_TLS: "disable",
  AUTH_VISTORIA_ORIGINS: ORIGIN,
  AUTH_RATE_LIMIT_HMAC_KEY: TEST_HMAC_KEY,
  AUTH_LOGIN_EMAIL_MAX: "1000",
  AUTH_LOGIN_IP_MAX: "100000",
  API_RATE_LIMIT_MAX: "100000",
});

describe.skipIf(resolution.status === "absent")("papel de execução da API no PostgreSQL (integração, banco temporário)", () => {
  let temp: TemporaryDatabase;
  /** Conexão do papel de teste = dono das tabelas (papel de migrations deste teste). */
  let admin: pg.Client;
  /** Conexão crua com current_user = torres_runtime (para tentar o que a API nunca deveria conseguir). */
  let runtimeClient: pg.Client;
  let ownerConfig: ApiConfig;
  let runtimeConfig: ApiConfig;
  let ownerDb: Database;
  let runtimeDb: Database;
  let app: FastifyInstance;
  const tag = Date.now();
  const emails = { adminA: `rrole-a-${tag}@exemplo.test`, adminB: `rrole-b-${tag}@exemplo.test` };
  const ids = { tenantA: "", tenantB: "" };
  const cookies = { adminA: "", adminB: "" };

  async function login(email: string): Promise<string> {
    const response = await app.inject({ method: "POST", url: LOGIN_URL, headers: write, payload: { email, password: PASSWORD } });
    expect(response.statusCode, email).toBe(200);
    const cookie = `${COOKIE}=${response.cookies.find((cookie) => cookie.name === COOKIE)!.value}`;
    // Como o cliente real: o id público da sessão vem de GET /session/identity.
    const identity = await app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie } });
    expect(identity.statusCode, email).toBe(200);
    sessionIds.set(cookie, identity.json().session.id);
    return cookie;
  }

  /** SQLSTATE de uma instrução que DEVE falhar (autocommit; nada fica aplicado). */
  async function sqlState(client: pg.Client, text: string, values: unknown[] = []): Promise<string | undefined> {
    try {
      await client.query(text, values);
    } catch (error) {
      return (error as { code?: string }).code;
    }
    return "sucesso-inesperado";
  }

  beforeAll(async () => {
    const target = requireTestTarget(resolution);
    temp = await createTemporaryDatabase(target, "rrole");
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();

    // Pré-condições de provisionamento: falham com mensagem clara (sem nomes de credencial).
    const group = await admin.query<{ rolcanlogin: boolean; rolsuper: boolean; rolbypassrls: boolean; is_member: boolean; can_set: boolean }>(
      `SELECT r.rolcanlogin, r.rolsuper, r.rolbypassrls,
              pg_has_role(current_user, r.oid, 'MEMBER') AS is_member,
              pg_has_role(current_user, r.oid, 'SET') AS can_set
         FROM pg_roles r WHERE r.rolname = $1`,
      [RUNTIME_GROUP],
    );
    if (group.rows.length === 0) {
      throw new Error("Pré-condição P1.5.1: o papel de grupo torres_runtime não existe (ver docs/backend-database-roles.md).");
    }
    const runtime = group.rows[0]!;
    if (runtime.rolcanlogin || runtime.rolsuper || runtime.rolbypassrls) {
      throw new Error("Pré-condição P1.5.1: torres_runtime precisa ser NOLOGIN, sem SUPERUSER e sem BYPASSRLS.");
    }
    if (!runtime.is_member || !runtime.can_set) {
      throw new Error("Pré-condição P1.5.1: o papel de teste precisa ser membro de torres_runtime (GRANT torres_runtime TO <papel de teste>).");
    }

    ownerConfig = loadConfig(baseEnv(temp.url));
    runtimeConfig = loadConfig(baseEnv(`${temp.url}?${RUNTIME_ROLE_OPTION}`));
    await runMigrations({ config: ownerConfig.database, direction: "up", logger });

    const passwordHash = await createPasswordHasher({ config: ownerConfig.passwordHashing }).hash(PASSWORD);
    const seed = async (args: string[]) => {
      const plan = buildSeedPlan(parseSeedArgs(args), passwordHash, () => randomUUID());
      await executeSeedPlan(admin, plan);
      return plan;
    };
    ids.tenantA = (await seed(["--email", emails.adminA, "--tenant", "Empresa RROLE A:SUPER_ADMIN"])).tenants[0]!.id;
    ids.tenantB = (await seed(["--email", emails.adminB, "--tenant", "Empresa RROLE B:SUPER_ADMIN"])).tenants[0]!.id;

    ownerDb = createPostgresDatabase(ownerConfig.database!, { logger: pinoLike });
    runtimeDb = createPostgresDatabase(runtimeConfig.database!, { logger: pinoLike });
    runtimeClient = new pg.Client({ ...temp.clientConfig, options: `-c role=${RUNTIME_GROUP}` });
    await runtimeClient.connect();

    // A API inteira (login, sessão, rotas) sobre a conexão de execução.
    app = await buildApp({ config: runtimeConfig, database: runtimeDb, logDestination: sink });
    cookies.adminA = await login(emails.adminA);
    cookies.adminB = await login(emails.adminB);
  });

  afterAll(async () => {
    try {
      await app?.close(); // fecha runtimeDb
      await ownerDb?.close();
      await runtimeClient?.end();
      await admin?.end();
    } finally {
      await temp?.drop();
    }
  });

  it("pré-condições: o papel efetivo da conexão de execução é torres_runtime; o de teste não é superusuário nem BYPASSRLS", async () => {
    const effective = await runtimeDb.query<{ current: string; session_is_test: boolean }>(
      "SELECT current_user::text AS current, session_user = $1 AS session_is_test",
      [requireTestTarget(resolution).user],
    );
    expect(effective.rows[0]).toEqual({ current: RUNTIME_GROUP, session_is_test: true });
    const self = await admin.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user",
    );
    expect(self.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  // -------------------------------------------------------------------------
  // Verificação de inicialização no banco real
  // -------------------------------------------------------------------------

  it("verificação: o papel dono das tabelas (papel de migrations) é recusado como papel da API", async () => {
    const verdict = await verifyRuntimeDatabaseRole(ownerDb);
    expect(verdict.ok).toBe(false);
    expect(verdict.ok ? [] : verdict.reasons).toContain("object_owner");
  });

  it("verificação: com torres_runtime efetivo, a ÚNICA recusa é a troca de papel; os privilégios concedidos passam em todas as outras regras", async () => {
    await expect(verifyRuntimeDatabaseRole(runtimeDb)).resolves.toEqual({ ok: false, reasons: ["role_switched"] });
  });

  it("troca de papel na sessão é reversível: RESET ROLE fica no padrão da conexão, mas SET ROLE NONE volta ao papel de login (por isso a API exige session_user = current_user)", async () => {
    const loginRole = requireTestTarget(resolution).user;
    const identity = async (client: pg.Client) =>
      (await client.query<{ current: string; session: string }>("SELECT current_user::text AS current, session_user::text AS session")).rows[0]!;
    const client = new pg.Client({ ...temp.clientConfig, options: `-c role=${RUNTIME_GROUP}` });
    await client.connect();
    try {
      // Papel definido no INÍCIO da conexão: é o valor padrão da sessão.
      expect(await identity(client)).toEqual({ current: RUNTIME_GROUP, session: loginRole });
      // RESET ROLE volta ao padrão da sessão (o papel das opções de conexão), não ao papel de login.
      await client.query("RESET ROLE");
      expect(await identity(client)).toEqual({ current: RUNTIME_GROUP, session: loginRole });
      // SET ROLE NONE volta ao session_user: o papel de login, dono das tabelas. É essa fuga que a regra
      // session_user = current_user da verificação de inicialização (role_switched) impede de existir.
      await client.query("SET ROLE NONE");
      expect(await identity(client)).toEqual({ current: loginRole, session: loginRole });
    } finally {
      await client.end();
    }
  });

  it("inicialização real (prepareApi): recusa o papel de migrations e a troca de papel; nada escuta", async () => {
    for (const [config, reason] of [
      [ownerConfig, "object_owner"],
      [runtimeConfig, "role_switched"],
    ] as const) {
      const built: { app?: FastifyInstance } = {};
      const error = await prepareApi(config, {
        buildApp: async (options) => {
          built.app = await buildApp({ ...options, logDestination: sink });
          return built.app;
        },
        verifyDatabaseRole: verifyRuntimeDatabaseRole,
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(RuntimeRoleRejectedError);
      expect((error as RuntimeRoleRejectedError).reasons).toContain(reason);
      expect(built.app!.server.listening).toBe(false);
    }
  });

  // -------------------------------------------------------------------------
  // Privilégios mínimos: o que o papel de execução NÃO consegue
  // -------------------------------------------------------------------------

  it.each([
    ["DELETE físico de vistoria", "DELETE FROM vistoria.inspections"],
    ["TRUNCATE (ignoraria a RLS)", "TRUNCATE vistoria.inspections"],
    ["desligar a RLS (NO FORCE)", "ALTER TABLE vistoria.inspections NO FORCE ROW LEVEL SECURITY"],
    ["desligar a RLS (DISABLE)", "ALTER TABLE vistoria.inspections DISABLE ROW LEVEL SECURITY"],
    ["desligar gatilho de integridade", "ALTER TABLE vistoria.inspections DISABLE TRIGGER inspections_before_update"],
    ["criar tabela no esquema da aplicação", "CREATE TABLE vistoria.intrusa (id integer)"],
    ["criar tabela em public", "CREATE TABLE public.intrusa (id integer)"],
    ["criar esquema", "CREATE SCHEMA intruso"],
    ["criar função", "CREATE FUNCTION vistoria.intrusa() RETURNS integer LANGUAGE sql AS 'SELECT 1'"],
    ["ler tokens de uso único", "SELECT 1 FROM iam.one_time_tokens"],
    // Só `id` é legível (exigido pelo RETURNING id); o CONTEÚDO da trilha continua negado.
    ["ler o conteúdo da trilha de autenticação", "SELECT event, account_id, ip_hash FROM iam.auth_events"],
    ["ler o autor da revogação de um bootstrap", "SELECT revoked_by_account_id FROM iam.mfa_bootstrap_authorizations"],
    ["emitir autorização de bootstrap", "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, expires_at) VALUES (gen_random_uuid(), '\\x00', now())"],
    ["apagar autorização de bootstrap", "DELETE FROM iam.mfa_bootstrap_authorizations"],
    ["ler o histórico de migrations", "SELECT 1 FROM public.pgmigrations"],
    ["ler a trilha de vistorias", "SELECT 1 FROM vistoria.inspection_events"],
    ["trocar e-mail de conta", "UPDATE iam.accounts SET email = email"],
    ["trocar status de conta", "UPDATE iam.accounts SET status = status"],
    ["promover papel na empresa", "UPDATE iam.memberships SET role = 'SUPER_ADMIN'"],
    ["criar empresa", "INSERT INTO tenancy.tenants (id, status) VALUES (gen_random_uuid(), 'active')"],
    ["apagar vínculos", "DELETE FROM iam.memberships"],
    ["apagar sessões", "DELETE FROM iam.sessions"],
    ["conceder privilégio a outros (sem nenhum privilégio no objeto)", "GRANT SELECT ON iam.one_time_tokens TO PUBLIC"],
  ])("%s → permissão negada", async (_label, statement) => {
    expect(await sqlState(runtimeClient, statement), statement).toBe("42501");
  });

  it("trilha de autenticação: o papel de execução lê SÓ o identificador (o que o RETURNING id do login, logout e troca de empresa exige)", async () => {
    // Os logins do beforeAll gravaram eventos pelo próprio papel de execução (INSERT ... RETURNING id).
    const readable = await runtimeClient.query<Record<string, unknown>>("SELECT id FROM iam.auth_events");
    expect(readable.rows.length).toBeGreaterThanOrEqual(2);
    for (const row of readable.rows) expect(Object.keys(row)).toEqual(["id"]);
    // Qualquer outra coluna, isolada, continua negada.
    for (const column of ["event", "account_id", "ip_hash", "session_id", "tenant_id", "created_at"]) {
      expect(await sqlState(runtimeClient, `SELECT ${column} FROM iam.auth_events`), column).toBe("42501");
    }
  });

  it("consumo do bootstrap: gravar o evento direto é recusado pelo banco (quem grava é o gatilho do consumo)", async () => {
    expect(await sqlState(runtimeClient, "INSERT INTO iam.auth_events (event) VALUES ('mfa_bootstrap_consumed')")).toBe("23514");
    expect(
      await sqlState(runtimeClient, "INSERT INTO iam.auth_events (account_id, event, bootstrap_authorization_id) VALUES (gen_random_uuid(), 'mfa_bootstrap_consumed', gen_random_uuid())"),
    ).toBe("23514");
  });

  // -------------------------------------------------------------------------
  // RLS continua valendo para o papel de execução
  // -------------------------------------------------------------------------

  it("RLS: sem contexto de empresa nada aparece; com o contexto de A, só A; UPDATE na vistoria de B afeta 0 linhas", async () => {
    const a = await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookies.adminA), payload: { clientName: "Cliente A" } });
    const b = await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookies.adminB), payload: { clientName: "Cliente B" } });
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    const idB = (b.json() as { id: string }).id;

    expect((await runtimeClient.query("SELECT 1 FROM vistoria.inspections")).rowCount).toBe(0);

    await runtimeClient.query("BEGIN");
    try {
      await runtimeClient.query(SET_TENANT_CONTEXT_SQL, [ids.tenantA]);
      const visible = await runtimeClient.query<{ tenant_id: string }>("SELECT DISTINCT tenant_id FROM vistoria.inspections");
      expect(visible.rows.map((row) => row.tenant_id)).toEqual([ids.tenantA]);
      const crossUpdate = await runtimeClient.query("UPDATE vistoria.inspections SET client_name = 'Invasão' WHERE id = $1", [idB]);
      expect(crossUpdate.rowCount).toBe(0);
      // INSERT com a empresa de B no contexto de A: recusado pela política (WITH CHECK).
      await runtimeClient.query("SAVEPOINT s1");
      const insertState = await sqlState(runtimeClient, "INSERT INTO vistoria.inspection_counters (tenant_id, last_number) VALUES ($1, 99)", [
        ids.tenantB,
      ]);
      await runtimeClient.query("ROLLBACK TO SAVEPOINT s1");
      expect(insertState).toBe("42501");
    } finally {
      await runtimeClient.query("ROLLBACK");
    }

    // B continua intacta (conferido pelo dono, no contexto de B).
    await admin.query("BEGIN");
    try {
      await admin.query(SET_TENANT_CONTEXT_SQL, [ids.tenantB]);
      const stored = await admin.query<{ client_name: string }>("SELECT client_name FROM vistoria.inspections WHERE id = $1", [idB]);
      expect(stored.rows[0]!.client_name).toBe("Cliente B");
    } finally {
      await admin.query("ROLLBACK");
    }
  });

  it("gatilho continua protegendo a identidade mesmo com UPDATE concedido: trocar o número da vistoria → 23514", async () => {
    await runtimeClient.query("BEGIN");
    try {
      await runtimeClient.query(SET_TENANT_CONTEXT_SQL, [ids.tenantA]);
      const own = await runtimeClient.query<{ id: string }>("SELECT id FROM vistoria.inspections LIMIT 1");
      expect(own.rows).toHaveLength(1);
      const state = await sqlState(runtimeClient, "UPDATE vistoria.inspections SET number = number + 1000 WHERE id = $1", [own.rows[0]!.id]);
      expect(state).toBe("23514");
    } finally {
      await runtimeClient.query("ROLLBACK");
    }
  });

  // -------------------------------------------------------------------------
  // A API funciona com SÓ os privilégios concedidos (e o isolamento se mantém)
  // -------------------------------------------------------------------------

  it("API pelo papel de execução: login, sessão, criar, listar, editar, arquivar, excluir; outra empresa → 404; logout", async () => {
    const session = await app.inject({ method: "GET", url: CURRENT_SESSION_URL, headers: { cookie: cookies.adminA } });
    expect(session.statusCode).toBe(200);
    expect(session.json()).toMatchObject({ authenticated: true });

    const created = await app.inject({
      method: "POST",
      url: INSPECTIONS_URL,
      headers: writeAs(cookies.adminA),
      payload: { clientName: "Cliente Fluxo", plate: "ABC1D23" },
    });
    expect(created.statusCode).toBe(201);
    const draft = created.json() as { id: string; rowVersion: number };

    const otherTenant = await app.inject({
      method: "POST",
      url: INSPECTIONS_URL,
      headers: writeAs(cookies.adminB),
      payload: { clientName: "Cliente Fluxo B" },
    });
    expect(otherTenant.statusCode).toBe(201);
    const draftB = otherTenant.json() as { id: string; rowVersion: number };

    const list = await app.inject({ method: "GET", url: INSPECTIONS_URL, headers: { cookie: cookies.adminA } });
    expect(list.statusCode).toBe(200);
    const listedIds = (list.json() as { items: { id: string }[] }).items.map((item) => item.id);
    expect(listedIds).toContain(draft.id);
    expect(listedIds).not.toContain(draftB.id);

    // Isolamento: A não lê, não edita, não arquiva nem exclui a de B (mesma resposta de inexistente).
    const url = (id: string) => `${INSPECTIONS_URL}/${id}`;
    expect((await app.inject({ method: "GET", url: url(draftB.id), headers: { cookie: cookies.adminA } })).statusCode).toBe(404);
    expect(
      (await app.inject({ method: "PATCH", url: url(draftB.id), headers: writeAs(cookies.adminA), payload: { rowVersion: 1, clientName: "X" } }))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: "POST", url: `${url(draftB.id)}/archive`, headers: writeAs(cookies.adminA), payload: { rowVersion: 1 } }))
        .statusCode,
    ).toBe(404);
    expect(
      (await app.inject({ method: "DELETE", url: `${url(draftB.id)}?rowVersion=1`, headers: writeAs(cookies.adminA), payload: {} })).statusCode,
    ).toBe(404);

    // Escritas próprias: UPDATE (conteúdo, arquivar, desarquivar) e exclusão LÓGICA.
    const edited = await app.inject({
      method: "PATCH",
      url: url(draft.id),
      headers: writeAs(cookies.adminA),
      payload: { rowVersion: draft.rowVersion, clientName: "Cliente Editado" },
    });
    expect(edited.statusCode).toBe(200);
    const archived = await app.inject({
      method: "POST",
      url: `${url(draft.id)}/archive`,
      headers: writeAs(cookies.adminA),
      payload: { rowVersion: (edited.json() as { rowVersion: number }).rowVersion },
    });
    expect(archived.statusCode).toBe(200);
    const restored = await app.inject({
      method: "POST",
      url: `${url(draft.id)}/unarchive`,
      headers: writeAs(cookies.adminA),
      payload: { rowVersion: (archived.json() as { rowVersion: number }).rowVersion },
    });
    expect(restored.statusCode).toBe(200);
    const removed = await app.inject({
      method: "DELETE",
      url: `${url(draft.id)}?rowVersion=${(restored.json() as { rowVersion: number }).rowVersion}`,
      headers: writeAs(cookies.adminA),
      payload: {},
    });
    expect(removed.statusCode).toBe(204);

    // Eventos e trilha gravados (conferidos pelo dono: o papel de execução não lê as trilhas).
    await admin.query("BEGIN");
    try {
      await admin.query(SET_TENANT_CONTEXT_SQL, [ids.tenantA]);
      const events = await admin.query<{ event: string }>(
        "SELECT event FROM vistoria.inspection_events WHERE inspection_id = $1 ORDER BY row_version",
        [draft.id],
      );
      expect(events.rows.map((row) => row.event)).toEqual(["created", "updated", "archived", "unarchived", "deleted"]);
    } finally {
      await admin.query("ROLLBACK");
    }
    const authEvents = await admin.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM iam.auth_events e JOIN iam.accounts a ON a.id = e.account_id WHERE a.email = $1 AND e.event = 'login_succeeded'",
      [emails.adminA],
    );
    expect(authEvents.rows[0]!.count).toBeGreaterThanOrEqual(1);

    const logout = await app.inject({ method: "POST", url: LOGOUT_URL, headers: writeAs(cookies.adminA), payload: {} });
    expect(logout.statusCode).toBe(204);
    expect((await app.inject({ method: "GET", url: CURRENT_SESSION_URL, headers: { cookie: cookies.adminA } })).json()).toMatchObject({
      authenticated: false,
    });
  });
});
