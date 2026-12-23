import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { chromium, type Browser } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { verifyRuntimeDatabaseRole } from "../../server/src/infra/database/runtime-role-guard.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { prepareApi } from "../../server/src/startup.ts";
import { loadInspectionConflict, resolveInspectionConflict } from "@/app/torres/torres-inspection-conflict";
import { createInspectionEditor } from "@/app/torres/torres-inspection-edit";
import { toInspectionForm } from "@/app/torres/torres-inspection-form";
import { createTorresApiClient, createTorresVistoriaApi, type TorresVistoriaApi } from "@/infra/torres-api";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, testClientConfig, testDatabaseUrl, type TemporaryDatabase } from "../server/support/test-database.ts";
import { assertSerialHomologation, HOMOLOG_API_POOL_MAX } from "../server/support/homologation-api.ts";

/**
 * P1.6.4.7 — homologação do ciclo de criação e edição de rascunhos com a API e o PostgreSQL REAIS, num banco TEMPORÁRIO
 * `torres_insptest_<aleatório>` (nunca torres_dev), criado, migrado e removido aqui. Mesmas duas identidades das
 * homologações anteriores (docs/backend-database-roles.md): torres_homolog_mfa administra; torres_homolog_api é a única
 * da API. Executada só pelo runner aprovado (trava, listagem antes/depois, torres_dev conferido).
 *
 * O ciclo do conflito usa os módulos REAIS do frontend (cliente HTTP, editor, comparação e decisões) contra a API real;
 * a tela roda no Chrome, servida por um Vite em memória com `envDir` vazio (nenhum .env é lido). Dados fictícios.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const apiResolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_API_DATABASE_URL);
const ADMIN_ROLE = "torres_homolog_mfa";
const API_ROLE = "torres_homolog_api";
/** Os papéis temporários precisam valer pelo menos isto além do início (a suíte leva poucos minutos). */
const MIN_VALIDITY = "20 minutes";
const PASSWORD = "frase-de-homologacao-edicao-123";
const V1 = "/api/v1/vistoria";
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe.skipIf(resolution.status === "absent" || apiResolution.status === "absent")("criação e edição de rascunhos Torres (API e PostgreSQL reais)", () => {
  let temp: TemporaryDatabase;
  let owner: pg.Client;
  let app: FastifyInstance;
  let apiOrigin: string;
  let vite: ViteDevServer;
  let viteOrigin: string;
  let browser: Browser;
  let envDir: string;
  let cacheDir: string;
  let passwordHash: string;
  const tenants = { X: randomUUID(), Y: randomUUID() };
  const emails = { adminX: "admin-x@edicao.test", inspectorX: "vistoriador-x@edicao.test", adminY: "admin-y@edicao.test", both: "duas@edicao.test" };
  const accounts: Record<string, string> = {};

  interface Session {
    /** Cliente HTTP REAL do frontend, ligado a esta sessão. */
    api: TorresVistoriaApi;
    /** Corpos dos PATCH enviados por esta sessão, na ordem. */
    patches: Array<Record<string, unknown>>;
    /** Pedido cru (para o que o cliente do frontend recusa antes de enviar). */
    raw(method: "GET" | "POST" | "PATCH", target: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }>;
  }

  async function createAccount(email: string, roles: Array<[keyof typeof tenants, "SUPER_ADMIN" | "INSPECTOR"]>) {
    const id = randomUUID();
    accounts[email] = id;
    await owner.query("INSERT INTO iam.accounts (id, email, password_hash, password_algo, password_changed_at) VALUES ($1, $2, $3, 'argon2id', now())", [
      id,
      email,
      passwordHash,
    ]);
    for (const [tenant, role] of roles) {
      await owner.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [id, tenants[tenant], role]);
    }
  }

  /** Login real de uma conta de uma empresa só. Cada chamada abre uma sessão NOVA. */
  async function signIn(email: string): Promise<Session> {
    const writeHeaders = { origin: viteOrigin, "x-torres-request": "1", "content-type": "application/json" };
    const response = await fetch(`${apiOrigin}${V1}/auth/login`, { method: "POST", headers: writeHeaders, body: JSON.stringify({ email, password: PASSWORD }) });
    expect(response.status).toBe(200);
    const cookie = response.headers.getSetCookie().find((line) => line.startsWith("torres_vistoria_sid="))!.split(";", 1)[0]!;
    const identity = (await (await fetch(`${apiOrigin}${V1}/session/identity`, { headers: { cookie } })).json()) as { session: { id: string } };
    const session = { id: identity.session.id, isCurrent: () => true };
    const patches: Array<Record<string, unknown>> = [];
    const send = (url: string, init: RequestInit) => {
      const headers = { ...(init.headers as Record<string, string>), cookie, ...(init.method === "GET" ? {} : { origin: viteOrigin }) };
      if (init.method === "PATCH") patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return fetch(url, { method: init.method!, headers, ...(init.body ? { body: init.body } : {}) });
    };
    const api = createTorresVistoriaApi(createTorresApiClient({ baseUrl: apiOrigin, fetch: send, session: () => session }));
    return {
      api,
      patches,
      raw: async (method, target, body) => {
        const answer = await fetch(`${apiOrigin}${V1}${target}`, {
          method,
          headers: method === "GET" ? { cookie } : { ...writeHeaders, cookie, "x-torres-session": session.id },
          ...(method === "GET" ? {} : { body: JSON.stringify(body ?? {}) }),
        });
        return { status: answer.status, body: (await answer.json().catch(() => ({}))) as Record<string, unknown> };
      },
    };
  }

  /** Linha gravada, lida pelo dono do banco temporário no contexto da empresa (a RLS vale também para ele). */
  async function stored(tenant: keyof typeof tenants, id: string): Promise<Record<string, unknown> | undefined> {
    await owner.query("BEGIN READ ONLY");
    try {
      await owner.query(SET_TENANT_CONTEXT_SQL, [tenants[tenant]]);
      return (await owner.query("SELECT * FROM vistoria.inspections WHERE id = $1", [id])).rows[0];
    } finally {
      await owner.query("ROLLBACK");
    }
  }
  async function updateEvents(tenant: keyof typeof tenants, id: string): Promise<number> {
    await owner.query("BEGIN READ ONLY");
    try {
      await owner.query(SET_TENANT_CONTEXT_SQL, [tenants[tenant]]);
      return (await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM vistoria.inspection_events WHERE inspection_id = $1 AND event = 'updated'", [id])).rows[0]!.n;
    } finally {
      await owner.query("ROLLBACK");
    }
  }
  /** Erro de uma chamada do cliente do frontend. */
  const failure = async (promise: Promise<unknown>) =>
    promise.then(
      () => null,
      (error: unknown) => error as { kind: string; status: number | null; code: string },
    );

  let adminX: Session;
  let adminX2: Session;
  let inspectorX: Session;
  let adminY: Session;

  beforeAll(async () => {
    // Papel da API com CONNECTION LIMIT 5: só em execução serial (P1.7.4d). Antes de criar qualquer banco.
    assertSerialHomologation();
    const admin = requireTestTarget(resolution);
    if (apiResolution.status !== "ok") throw new Error("TORRES_TEST_API_DATABASE_URL recusada pelo helper.");
    const api = apiResolution.target;
    if (admin.user !== ADMIN_ROLE || api.user !== API_ROLE || api.host !== admin.host || api.port !== admin.port) {
      throw new Error(`Conexões fora do contrato: ${ADMIN_ROLE} e ${API_ROLE}, mesmo host e porta.`);
    }

    // Antes de criar qualquer coisa: só leitura do catálogo de papéis e de bancos.
    const check = new pg.Client(testClientConfig(admin));
    await check.connect();
    try {
      const roles = (
        await check.query<{ name: string; valid: boolean; login: boolean; admin_attrs: boolean; createdb: boolean; dev: boolean }>(
          `SELECT r.rolname::text AS name,
                  (r.rolvaliduntil IS NOT NULL AND r.rolvaliduntil > now() + $3::interval) AS valid,
                  r.rolcanlogin AS login,
                  (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolreplication) AS admin_attrs,
                  r.rolcreatedb AS createdb,
                  has_database_privilege(r.oid, 'torres_dev', 'CONNECT') AS dev
             FROM pg_roles r WHERE r.rolname IN ($1, $2)`,
          [ADMIN_ROLE, API_ROLE, MIN_VALIDITY],
        )
      ).rows;
      for (const name of [ADMIN_ROLE, API_ROLE]) {
        const role = roles.find((row) => row.name === name);
        if (!role) throw new Error(`Papel ${name} ausente: abortado antes de criar o banco.`);
        if (!role.valid) throw new Error(`Papel ${name} vencido ou sem prazo (VALID UNTIL): abortado antes de criar o banco.`);
        if (!role.login || role.admin_attrs) throw new Error(`Papel ${name} com atributos diferentes do aprovado: abortado.`);
        if (role.createdb !== (name === ADMIN_ROLE)) throw new Error(`CREATEDB de ${name} diferente do aprovado: abortado.`);
        if (role.dev) throw new Error(`Papel ${name} conseguiria conectar ao torres_dev: abortado antes de criar o banco.`);
      }
    } finally {
      await check.end();
    }

    temp = await createTemporaryDatabase(admin, "insp");
    owner = new pg.Client(temp.clientConfig);
    await owner.connect();
    const dbOwner = await owner.query<{ owner: string }>("SELECT pg_get_userbyid(datdba)::text AS owner FROM pg_database WHERE datname = current_database()");
    if (dbOwner.rows[0]!.owner !== ADMIN_ROLE) throw new Error("O banco temporário não pertence ao papel administrativo: abortado.");
    const migrationConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" });
    await runMigrations({ config: migrationConfig.database!, direction: "up", logger: silent });
    await owner.query(`REVOKE CONNECT, TEMPORARY ON DATABASE ${temp.name} FROM PUBLIC`);
    await owner.query(`GRANT CONNECT ON DATABASE ${temp.name} TO ${API_ROLE}`);

    const vitePort = 35_000 + Math.floor(Math.random() * 2_000);
    viteOrigin = `http://127.0.0.1:${vitePort}`;
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: testDatabaseUrl(api, temp.name),
      DATABASE_POOL_MAX: HOMOLOG_API_POOL_MAX,
      DATABASE_TLS: "disable",
      AUTH_VISTORIA_ORIGINS: viteOrigin,
      AUTH_CONSULTA_ORIGINS: "http://127.0.0.1:1",
    });
    // Mesmo caminho do main.ts: só sobe se a verificação do papel de execução aprovar.
    app = await prepareApi(config, {
      buildApp: (options) => buildApp({ ...options, logDestination: { write: () => undefined } }),
      verifyDatabaseRole: verifyRuntimeDatabaseRole,
    });
    if (!app.db) throw new Error("API sem conexão com o banco.");
    const identity = await app.db.query<{ session_user: string; current_user: string }>("SELECT session_user::text, current_user::text");
    expect(identity.rows[0]).toEqual({ session_user: API_ROLE, current_user: API_ROLE });
    await app.listen({ host: "127.0.0.1", port: 0 });
    apiOrigin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

    passwordHash = await createPasswordHasher({ config: config.passwordHashing }).hash(PASSWORD);
    for (const [label, id] of Object.entries(tenants)) {
      await owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [id, `Empresa Edição ${label}`]);
    }
    await createAccount(emails.adminX, [["X", "SUPER_ADMIN"]]);
    await createAccount(emails.inspectorX, [["X", "INSPECTOR"]]);
    await createAccount(emails.adminY, [["Y", "SUPER_ADMIN"]]);
    await createAccount(emails.both, [["X", "SUPER_ADMIN"], ["Y", "SUPER_ADMIN"]]);
    [adminX, adminX2, inspectorX, adminY] = [await signIn(emails.adminX), await signIn(emails.adminX), await signIn(emails.inspectorX), await signIn(emails.adminY)];
    console.log("[homologação] banco temporário, API e contas prontos");

    envDir = mkdtempSync(path.join(tmpdir(), "torres-edit-env-"));
    cacheDir = mkdtempSync(path.join(tmpdir(), "torres-edit-vite-"));
    process.env.VITE_AUTH_PROVIDER = "torres";
    vite = await createServer({
      configFile: path.resolve(__dirname, "../../vite.config.ts"),
      root: path.resolve(__dirname, "../.."),
      envDir,
      cacheDir,
      logLevel: "error",
      server: { host: "127.0.0.1", port: vitePort, strictPort: true, hmr: false, proxy: { "/api": { target: apiOrigin, changeOrigin: false } } },
    });
    await vite.listen();
    browser = await chromium.launch({ channel: "chrome", headless: true });
  }, 300_000);

  afterAll(async () => {
    delete process.env.VITE_AUTH_PROVIDER;
    const steps: Array<() => Promise<unknown>> = [
      async () => browser?.close(),
      async () => vite?.close(),
      async () => app?.close(),
      async () => owner?.end(),
      async () => temp?.drop(),
    ];
    const failures: unknown[] = [];
    for (const step of steps) await step().catch((error: unknown) => failures.push(error));
    for (const dir of [envDir, cacheDir]) if (dir) rmSync(dir, { recursive: true, force: true });
    if (failures.length) throw failures[0];
  }, 120_000);

  it("A. criação parcial e consulta: resposta, persistência e versão 1", async () => {
    const created = await adminX.api.createInspection({ clientName: "Cliente Homologação A", plate: "HOM1A23", inspectionDate: "2026-12-01" });
    expect(created).toMatchObject({ number: 1, status: "DRAFT", rowVersion: 1, clientName: "Cliente Homologação A", plate: "HOM1A23", location: null, mileage: null });
    expect(created.responsibleAccountId).toBe(accounts[emails.adminX]);
    expect(await adminX.api.getInspection(created.id)).toEqual(created);
    expect(await stored("X", created.id)).toMatchObject({ tenant_id: tenants.X, client_name: "Cliente Homologação A", plate: "HOM1A23", location: null, row_version: 1, status: "DRAFT" });
    expect(await stored("Y", created.id)).toBeUndefined();
  });

  it("B. edição: só o modificado vai, a versão avança uma vez, o omitido fica; sem alteração, nada muda", async () => {
    const created = await adminX.api.createInspection({ clientName: "Cliente B", plate: "HOM2B34", brand: "Fiat" });
    const editor = createInspectionEditor(adminX.api, created);
    const before = adminX.patches.length;
    const outcome = await editor.save({ ...toInspectionForm(created), color: "Prata" });
    expect(outcome).toMatchObject({ status: "saved", inspection: { color: "Prata", rowVersion: 2, clientName: "Cliente B", brand: "Fiat" } });
    expect(adminX.patches.slice(before)).toEqual([{ rowVersion: 1, color: "Prata" }]);
    expect(await stored("X", created.id)).toMatchObject({ color: "Prata", client_name: "Cliente B", plate: "HOM2B34", brand: "Fiat", row_version: 2 });
    expect(await updateEvents("X", created.id)).toBe(1);

    // Sem alteração: o formulário nem envia...
    const saved = editor.original();
    expect(await editor.save({ ...toInspectionForm(saved), plate: "hom-2b34" })).toEqual({ status: "unchanged", unconfirmed: false });
    expect(adminX.patches.length).toBe(before + 1);
    // ...e, se alguém enviar os mesmos valores, o servidor não grava versão nem evento.
    expect(await adminX.api.updateInspection(created.id, { rowVersion: 2, color: "Prata", clientName: "Cliente B" })).toEqual(saved);
    expect(await stored("X", created.id)).toMatchObject({ row_version: 2 });
    expect(await updateEvents("X", created.id)).toBe(1);
  });

  it("C1. concorrência real: dois envios da mesma versão, um grava e o outro recebe 409 sem sobrescrever", async () => {
    const created = await adminX.api.createInspection({ clientName: "Corrida" });
    const results = await Promise.all([
      adminX.raw("PATCH", `/inspections/${created.id}`, { rowVersion: 1, clientName: "Primeiro" }),
      adminX2.raw("PATCH", `/inspections/${created.id}`, { rowVersion: 1, clientName: "Segundo" }),
    ]);
    const statuses = results.map((result) => result.status).sort();
    expect(statuses).toEqual([200, 409]);
    const loser = results.find((result) => result.status === 409)!;
    expect(loser.body).toMatchObject({ error: { code: "INSPECTION_VERSION_CONFLICT" } });
    const winner = results.find((result) => result.status === 200)!.body;
    expect(await stored("X", created.id)).toMatchObject({ client_name: winner.clientName, row_version: 2 });
    expect(await updateEvents("X", created.id)).toBe(1);
  });

  it("C2. conflito resolvido campo a campo: nada sai antes do salvar, versão mais recente, e novo conflito depois", async () => {
    const created = await adminX.api.createInspection({ clientName: "Original", color: "Prata", brand: "Fiat", model: "Argo", situation: "PARTICULAR" });
    const editor = createInspectionEditor(adminX.api, created);
    const local = { ...toInspectionForm(created), clientName: "Minha alteração", color: "Azul", model: "Pulse", situation: "LOJA" };
    // Outra operação autorizada (outra sessão da mesma empresa) grava antes.
    const theirs = await adminX2.api.updateInspection(created.id, { rowVersion: 1, clientName: "Do servidor", color: "Azul", brand: "VW", situation: "LEILAO" });
    expect(theirs.rowVersion).toBe(2);

    const sent = adminX.patches.length;
    expect(await editor.save(local)).toEqual({ status: "conflict", reason: "changed", unconfirmed: false });
    expect(editor.save(local)).toBeNull(); // trancado: nenhum reenvio
    expect(adminX.patches.length).toBe(sent + 1);
    expect(await stored("X", created.id)).toMatchObject({ client_name: "Do servidor", model: "Argo", situation: "LEILAO", row_version: 2 });

    // Busca da versão atual (GET real) e comparação das três versões.
    const loaded = await loadInspectionConflict(adminX.api, created, local);
    if (loaded.status !== "review") throw new Error(`busca: ${loaded.status}`);
    const { review } = loaded;
    expect(review.current.rowVersion).toBe(2);
    expect(review.conflicts).toEqual([
      { field: "clientName", mine: "Minha alteração", current: "Do servidor" },
      { field: "situation", mine: "LOJA", current: "LEILAO" },
    ]);
    expect(review.updatedFromServer).toEqual(["brand", "color"]); // só no servidor, e igual nos dois lados
    expect(review.values).toMatchObject({ model: "Pulse", brand: "VW", color: "Azul" }); // só local fica; só servidor vale
    expect(resolveInspectionConflict(review, { clientName: "mine" })).toMatchObject({ ok: false, reason: "pending", pending: ["situation"] });

    const resolved = resolveInspectionConflict(review, { clientName: "mine", situation: "server" });
    if (!resolved.ok) throw new Error(resolved.reason);
    expect(editor.adopt(resolved.current)).toBe(true);
    expect(adminX.patches.length).toBe(sent + 1); // decidir e aplicar não envia
    expect(await stored("X", created.id)).toMatchObject({ client_name: "Do servidor", row_version: 2 });

    // Novo conflito depois da reconciliação.
    await adminX2.api.updateInspection(created.id, { rowVersion: 2, mileage: 100 });
    expect(await editor.save(resolved.values)).toMatchObject({ status: "conflict", reason: "changed" });
    expect(adminX.patches.at(-1)).toMatchObject({ rowVersion: 2 });
    const again = await loadInspectionConflict(adminX.api, editor.original(), resolved.values);
    if (again.status !== "review") throw new Error(`busca: ${again.status}`);
    expect(again.review.conflicts).toEqual([]);
    expect(again.review.updatedFromServer).toEqual(["mileage"]);
    const final = resolveInspectionConflict(again.review, {});
    if (!final.ok) throw new Error(final.reason);
    expect(editor.adopt(final.current)).toBe(true);

    // Só o salvar explícito envia, com a versão mais recente e só o que difere dela.
    expect(await editor.save(final.values)).toMatchObject({ status: "saved", inspection: { rowVersion: 4 } });
    expect(adminX.patches.at(-1)).toEqual({ rowVersion: 3, clientName: "Minha alteração", model: "Pulse" });
    expect(adminX.patches.length).toBe(sent + 3);
    expect(await stored("X", created.id)).toMatchObject({
      client_name: "Minha alteração",
      model: "Pulse",
      color: "Azul",
      brand: "VW",
      situation: "LEILAO",
      mileage: 100,
      row_version: 4,
    });
    console.log("[homologação] conflito 409 resolvido campo a campo no PostgreSQL");
  });

  it("E1. isolamento e papéis: outra empresa e outro responsável não leem nem alteram; SUPER_ADMIN e INSPECTOR no seu escopo", async () => {
    const ofX = await adminX.api.createInspection({ clientName: "Só da X", plate: "XXX1X11" });
    const ofInspector = await inspectorX.api.createInspection({ clientName: "Do vistoriador" });

    for (const attempt of [failure(adminY.api.getInspection(ofX.id)), failure(adminY.api.updateInspection(ofX.id, { rowVersion: 1, clientName: "Invasão" }))]) {
      expect(await attempt).toMatchObject({ kind: "not_found", status: 404, code: "INSPECTION_NOT_FOUND" });
    }
    // INSPECTOR: só as dele.
    expect(await failure(inspectorX.api.updateInspection(ofX.id, { rowVersion: 1, clientName: "Alheia" }))).toMatchObject({ status: 404 });
    expect(await inspectorX.api.updateInspection(ofInspector.id, { rowVersion: 1, color: "Azul" })).toMatchObject({ rowVersion: 2 });
    // SUPER_ADMIN: as da empresa toda.
    expect(await adminX.api.updateInspection(ofInspector.id, { rowVersion: 2, model: "Argo" })).toMatchObject({ rowVersion: 3, responsibleAccountId: accounts[emails.inspectorX] });
    expect(await stored("X", ofX.id)).toMatchObject({ client_name: "Só da X", row_version: 1 });
    expect(await stored("Y", ofX.id)).toBeUndefined();
    expect((await adminY.api.listInspections()).items.map((item) => item.id)).not.toContain(ofX.id);
  });

  it("E2. empresa e campos imutáveis enviados pelo cliente: recusados (400), nada gravado", async () => {
    const created = await adminX.api.createInspection({ clientName: "Imutáveis" });
    // O cliente do frontend nem envia...
    expect(await failure(adminX.api.updateInspection(created.id, { rowVersion: 1, tenantId: tenants.Y } as never))).toBeInstanceOf(TypeError);
    // ...e o servidor recusa quem enviar.
    const forbidden: Array<Record<string, unknown>> = [
      { tenantId: tenants.Y },
      { status: "COMPLETED" },
      { number: 99 },
      { responsibleAccountId: accounts[emails.adminY] },
      { createdByAccountId: accounts[emails.adminY] },
      { id: randomUUID() },
      { createdAt: "2020-01-01T00:00:00.000Z" },
      { accountId: accounts[emails.adminY] },
    ];
    for (const extra of forbidden) {
      const answer = await adminX.raw("PATCH", `/inspections/${created.id}`, { rowVersion: 1, clientName: "Não", ...extra });
      expect(answer.status, JSON.stringify(Object.keys(extra))).toBe(400);
    }
    expect((await adminX.raw("POST", "/inspections", { clientName: "Não", tenantId: tenants.Y })).status).toBe(400);
    expect(await stored("X", created.id)).toMatchObject({ client_name: "Imutáveis", row_version: 1, status: "DRAFT", number: created.number, tenant_id: tenants.X });
    expect(await updateEvents("X", created.id)).toBe(0);
  });

  it("E3. RLS e contexto de empresa no papel da API: sem contexto nada; com contexto só a empresa; outra empresa intocável", async () => {
    const ofY = await adminY.api.createInspection({ clientName: "Só da Y" });
    const ofX = await adminX.api.createInspection({ clientName: "Contexto X" });
    const db = app.db!;
    const flags = await owner.query<{ relname: string; rls: boolean; forced: boolean }>(
      `SELECT c.relname::text, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'vistoria' AND c.relname IN ('inspections', 'inspection_events', 'inspection_counters') ORDER BY 1`,
    );
    expect(flags.rows).toEqual(["inspection_counters", "inspection_events", "inspections"].map((relname) => ({ relname, rls: true, forced: true })));
    const me = await db.query<{ bypass: boolean; owns: boolean }>(
      `SELECT r.rolbypassrls AS bypass, EXISTS (SELECT 1 FROM pg_class c WHERE c.relowner = r.oid) AS owns FROM pg_roles r WHERE r.rolname = current_user`,
    );
    expect(me.rows[0]).toEqual({ bypass: false, owns: false });

    expect((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM vistoria.inspections")).rows[0]!.n).toBe(0);
    const seen = await db.transaction(async (tx) => {
      await tx.query(SET_TENANT_CONTEXT_SQL, [tenants.X]);
      const rows = (await tx.query<{ id: string; tenant_id: string }>("SELECT id, tenant_id FROM vistoria.inspections")).rows;
      const touched = await tx.query("UPDATE vistoria.inspections SET client_name = 'Invasão' WHERE id = $1", [ofY.id]);
      return { rows, touched: touched.rowCount };
    });
    expect(seen.rows.length).toBeGreaterThan(0);
    expect(new Set(seen.rows.map((row) => row.tenant_id))).toEqual(new Set([tenants.X]));
    expect(seen.rows.map((row) => row.id)).toContain(ofX.id);
    expect(seen.touched).toBe(0);

    // Mover uma vistoria para outra empresa: recusado pelo gatilho de imutabilidade (SQLSTATE 23514, check_violation),
    // que roda antes do WITH CHECK da RLS. O pool da API entrega o erro como DatabaseQueryError, com o código
    // `PG_<SQLSTATE>` (server/src/infra/database/postgres.ts). A transação é desfeita: nada muda.
    const moved = await db
      .transaction(async (tx) => {
        await tx.query(SET_TENANT_CONTEXT_SQL, [tenants.X]);
        await tx.query("UPDATE vistoria.inspections SET tenant_id = $2 WHERE id = $1", [ofX.id, tenants.Y]);
        return "gravou";
      })
      .catch((error: { code?: string }) => error.code);
    expect(moved).toBe("PG_23514");
    expect(await stored("Y", ofY.id)).toMatchObject({ client_name: "Só da Y", row_version: 1 });
    expect(await stored("X", ofX.id)).toMatchObject({ tenant_id: tenants.X, row_version: 1 });
  });

  it("D. Chrome: conflito resolvido na tela, salvar explícito, descarte sem gravar, nova alteração e troca de empresa e logout sem vazar", async () => {
    const target = await adminX.api.createInspection({ clientName: "Cliente Navegador", color: "Prata", brand: "Fiat", model: "Argo" });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: "America/Sao_Paulo", locale: "pt-BR" });
    const page = await context.newPage();
    const errors: string[] = [];
    const supabase: string[] = [];
    const patches: Array<Record<string, unknown>> = [];
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (/supabase/i.test(url.href)) supabase.push(url.pathname);
      if (url.origin !== viteOrigin) return route.abort();
      if (route.request().method() === "PATCH") patches.push(route.request().postDataJSON() as Record<string, unknown>);
      return route.continue();
    });
    page.on("pageerror", (error) => errors.push(error.message));
    const shows = (text: string | RegExp, timeout = 15_000) =>
      page.getByText(text).filter({ visible: true }).first().waitFor({ timeout }).then(
        () => true,
        () => false,
      );
    const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" }).filter({ visible: true });
    const link = (name: string | RegExp) => page.getByRole("link", { name }).filter({ visible: true }).first();
    const field = (label: string) => page.getByLabel(label, { exact: true });
    const question = () => page.getByRole("dialog").getByText("Descartar as alterações?");
    const inDetail = () => shows("Somente para consulta.");

    await page.goto(`${viteOrigin}/login`, { timeout: 120_000 });
    const email = page.locator("#email").filter({ visible: true });
    await email.waitFor({ timeout: 60_000 });
    const consent = page.getByRole("button", { name: /aceitar|entendi|recusar/i }).first();
    if (await consent.isVisible().catch(() => false)) await consent.click();
    await email.fill(emails.both);
    await page.locator("#password").filter({ visible: true }).fill(PASSWORD);
    const terms = page.locator("form input[type=checkbox]").filter({ visible: true });
    if (!(await terms.isChecked())) await terms.check();
    await button(/Entrar no painel/).click();
    await page.getByRole("button", { name: /^Empresa Edição X/ }).click({ timeout: 30_000 });
    await link(/Trocar de empresa \(atual: Empresa Edição X\)/).waitFor({ timeout: 30_000 });

    // Conflito: a tela edita a versão 1 enquanto outra sessão grava a 2.
    await page.goto(`${viteOrigin}/vistorias/${target.id}/editar`);
    await button("Salvar alterações").waitFor({ timeout: 30_000 });
    await field("Nome").fill("Nome da tela");
    await field("Modelo").fill("Pulse");
    await adminX2.api.updateInspection(target.id, { rowVersion: 1, clientName: "Nome do servidor", brand: "VW" });
    await button("Salvar alterações").click();
    expect(await shows("A vistoria foi alterada em outro lugar")).toBe(true);
    expect(patches).toEqual([{ rowVersion: 1, clientName: "Nome da tela", model: "Pulse" }]);
    expect(await stored("X", target.id)).toMatchObject({ client_name: "Nome do servidor", model: "Argo", row_version: 2 });

    await button("Buscar a versão atual").click();
    expect(await shows("Compare com a versão atual")).toBe(true);
    expect(await shows("Atualizados com a versão atual, sem conflito: Marca.")).toBe(true);
    expect(await button("Salvar alterações").isDisabled()).toBe(true);
    // A proteção vale durante as decisões.
    await link("Voltar para a vistoria").click();
    await question().waitFor();
    await button("Continuar editando").click();
    await question().waitFor({ state: "hidden" });
    await page.getByRole("group", { name: "Nome do cliente", exact: true }).getByRole("radio", { name: /Manter minha alteração/ }).check();
    expect(await shows("Todos os conflitos foram resolvidos.")).toBe(true);
    await button("Aplicar ao formulário").click();
    expect(await shows("Nada foi salvo ainda")).toBe(true);
    await page.waitForTimeout(1_000);
    expect(patches).toHaveLength(1);
    expect(await stored("X", target.id)).toMatchObject({ client_name: "Nome do servidor", row_version: 2 });
    await button("Salvar alterações").click();
    expect(await inDetail()).toBe(true);
    expect(patches[1]).toEqual({ rowVersion: 2, clientName: "Nome da tela", model: "Pulse" });
    expect(await stored("X", target.id)).toMatchObject({ client_name: "Nome da tela", model: "Pulse", brand: "VW", color: "Prata", row_version: 3 });
    console.log("[homologação] Chrome: conflito resolvido e salvo");

    // Descarte: nada é gravado sem salvar.
    await link("Editar vistoria").click();
    await field("Cor").fill("Verde");
    await link("Cancelar").click();
    await question().waitFor();
    await button("Descartar").click();
    expect(await inDetail()).toBe(true);
    expect(patches).toHaveLength(2);
    expect(await stored("X", target.id)).toMatchObject({ color: "Prata", row_version: 3 });

    // Salvamento e nova alteração: a proteção volta a valer.
    await link("Editar vistoria").click();
    await field("Cor").fill("Verde");
    await button("Salvar alterações").click();
    expect(await inDetail()).toBe(true);
    expect(await stored("X", target.id)).toMatchObject({ color: "Verde", row_version: 4 });
    await link("Editar vistoria").click();
    await field("Cor").fill("Preto");
    await link("Voltar para a vistoria").click();
    await question().waitFor();
    await button("Continuar editando").click();
    await question().waitFor({ state: "hidden" });

    // Troca de empresa: confirmada, e nada da X aparece na Y.
    await link(/Trocar de empresa/).click();
    await question().waitFor();
    await button("Descartar").click();
    await page.getByRole("button", { name: /^Empresa Edição Y/ }).click({ timeout: 30_000 });
    await link(/Trocar de empresa \(atual: Empresa Edição Y\)/).waitFor({ timeout: 30_000 });
    await page.locator('a[href="/vistorias"]').filter({ visible: true }).first().click();
    expect(await shows("Só da Y", 30_000)).toBe(true);
    expect(await page.locator("body").innerText()).not.toMatch(/Nome da tela|Cliente Navegador|Pulse|Contexto X|Só da X/);
    await page.goto(`${viteOrigin}/vistorias/${target.id}/editar`);
    expect(await shows("Vistoria não encontrada", 30_000)).toBe(true);
    expect(await page.locator("form").count()).toBe(0);

    // Logout: a tela de login não tem nada da sessão anterior.
    await button("Abrir menu da conta").first().click();
    await page.getByRole("menuitem", { name: /Sair/ }).click();
    await page.locator("#email").filter({ visible: true }).waitFor({ timeout: 30_000 });
    expect(await page.locator("body").innerText()).not.toMatch(/Nome da tela|Só da Y|Empresa Edição/);
    const storage = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href]));
    expect(storage).not.toMatch(/Nome da tela|Pulse|Cliente Navegador|Só da Y/);

    expect(await stored("X", target.id)).toMatchObject({ color: "Verde", row_version: 4 });
    expect(patches.map((patch) => Object.keys(patch).join())).not.toContainEqual(expect.stringMatching(/tenant|account|status|number/i));
    expect(supabase).toEqual([]);
    expect(errors).toEqual([]);
    await context.close();
    console.log("[homologação] Chrome: descarte, nova alteração, troca de empresa e logout conferidos");
  }, 240_000);
});
