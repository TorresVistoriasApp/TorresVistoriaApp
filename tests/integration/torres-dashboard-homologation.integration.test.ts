import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { verifyRuntimeDatabaseRole } from "../../server/src/infra/database/runtime-role-guard.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { prepareApi } from "../../server/src/startup.ts";
import { dashboardBrandsQueryOptions, dashboardMonthlyQueryOptions, dashboardSummaryQueryOptions } from "@/app/torres/torres-dashboard";
import {
  createTorresApiClient,
  createTorresDashboardApi,
  createTorresVistoriaApi,
  type TorresDashboardApi,
  type TorresVistoriaApi,
} from "@/infra/torres-api";
import { watchPage } from "../helpers/browser-diagnostics";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, testClientConfig, testDatabaseUrl, type TemporaryDatabase } from "../server/support/test-database.ts";
import { assertSerialHomologation, HOMOLOG_API_POOL_MAX } from "../server/support/homologation-api.ts";

/**
 * P1.7.2 — homologação do Dashboard do modo Torres com o frontend, a API e o PostgreSQL REAIS, num banco TEMPORÁRIO
 * `torres_insptest_<aleatório>` (nunca torres_dev), criado, migrado e removido aqui. Mesmas duas identidades das
 * homologações anteriores (docs/backend-database-roles.md): torres_homolog_mfa administra; torres_homolog_api é a única
 * da API. Executada só pelo runner aprovado (trava, listagem antes/depois, torres_dev conferido).
 *
 * - Cliente HTTP e consultas REAIS do frontend (dashboard-api.ts, torres-dashboard.ts) contra a API real: o contrato
 *   validado pelo frontend bate com o que o PostgreSQL devolve, no escopo de cada sessão.
 * - A tela roda no Chrome, servida por um Vite em memória com `envDir` vazio (nenhum .env é lido). Dados fictícios.
 * - O limite geral de requisições da API desta suíte é alto (como em checklist.integration.test.ts e
 *   dashboard-homologation): todas as requisições saem do mesmo IP. O limitador continua ligado.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const apiResolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_API_DATABASE_URL);
const ADMIN_ROLE = "torres_homolog_mfa";
const API_ROLE = "torres_homolog_api";
const MIN_VALIDITY = "20 minutes";
const PASSWORD = "frase-de-homologacao-painel-123";
const V1 = "/api/v1/vistoria";
const YEAR = new Date().getFullYear();
const day = (month: number) => `${YEAR}-${String(month).padStart(2, "0")}-10`;
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe.skipIf(resolution.status === "absent" || apiResolution.status === "absent")("Dashboard Torres: frontend, API e PostgreSQL reais", () => {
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
  const emails = { adminX: "admin-x@painel.test", inspectorX: "vistoriador-x@painel.test", adminY: "admin-y@painel.test", both: "duas@painel.test" };

  interface Session {
    /** Clientes HTTP REAIS do frontend, ligados a esta sessão. */
    dashboard: TorresDashboardApi;
    vistoria: TorresVistoriaApi;
    /** Pedido cru (escritas que o cliente do frontend não oferece, como arquivar). */
    raw(method: "GET" | "POST", target: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }>;
  }

  async function createAccount(email: string, roles: Array<[keyof typeof tenants, "SUPER_ADMIN" | "INSPECTOR"]>) {
    const id = randomUUID();
    await owner.query("INSERT INTO iam.accounts (id, email, password_hash, password_algo, password_changed_at) VALUES ($1, $2, $3, 'argon2id', now())", [
      id,
      email,
      passwordHash,
    ]);
    for (const [tenant, role] of roles) {
      await owner.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [id, tenants[tenant], role]);
    }
  }

  /** Login real de uma conta de uma empresa só. */
  async function signIn(email: string): Promise<Session> {
    const writeHeaders = { origin: viteOrigin, "x-torres-request": "1", "content-type": "application/json" };
    const response = await fetch(`${apiOrigin}${V1}/auth/login`, { method: "POST", headers: writeHeaders, body: JSON.stringify({ email, password: PASSWORD }) });
    expect(response.status).toBe(200);
    const cookie = response.headers.getSetCookie().find((line) => line.startsWith("torres_vistoria_sid="))!.split(";", 1)[0]!;
    const identity = (await (await fetch(`${apiOrigin}${V1}/session/identity`, { headers: { cookie } })).json()) as { session: { id: string } };
    const session = { id: identity.session.id, isCurrent: () => true };
    const send = (url: string, init: RequestInit) =>
      fetch(url, { method: init.method!, headers: { ...(init.headers as Record<string, string>), cookie, ...(init.method === "GET" ? {} : { origin: viteOrigin }) }, ...(init.body ? { body: init.body } : {}) });
    const client = createTorresApiClient({ baseUrl: apiOrigin, fetch: send, session: () => session });
    return {
      dashboard: createTorresDashboardApi(client),
      vistoria: createTorresVistoriaApi(client),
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

  /** Contagem de referência, como dono, no contexto da empresa (a RLS vale também para ele). */
  async function ownerCount(tenant: keyof typeof tenants, where = "TRUE"): Promise<number> {
    await owner.query("BEGIN READ ONLY");
    try {
      await owner.query(SET_TENANT_CONTEXT_SQL, [tenants[tenant]]);
      return (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM vistoria.inspections WHERE deleted_at IS NULL AND ${where}`)).rows[0]!.n;
    } finally {
      await owner.query("ROLLBACK");
    }
  }

  let adminX: Session;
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

    // Antes de criar qualquer coisa: só leitura do catálogo de papéis.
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

    const vitePort = 37_000 + Math.floor(Math.random() * 2_000);
    viteOrigin = `http://127.0.0.1:${vitePort}`;
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: testDatabaseUrl(api, temp.name),
      DATABASE_POOL_MAX: HOMOLOG_API_POOL_MAX,
      DATABASE_TLS: "disable",
      AUTH_VISTORIA_ORIGINS: viteOrigin,
      AUTH_CONSULTA_ORIGINS: "http://127.0.0.1:1",
      API_RATE_LIMIT_MAX: "100000",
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
      await owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [id, `Empresa Painel ${label}`]);
    }
    await createAccount(emails.adminX, [["X", "SUPER_ADMIN"]]);
    await createAccount(emails.inspectorX, [["X", "INSPECTOR"]]);
    await createAccount(emails.adminY, [["Y", "SUPER_ADMIN"]]);
    await createAccount(emails.both, [["X", "SUPER_ADMIN"], ["Y", "SUPER_ADMIN"]]);
    [adminX, inspectorX, adminY] = [await signIn(emails.adminX), await signIn(emails.inspectorX), await signIn(emails.adminY)];

    // Empresa X — administrador: 3 rascunhos (Fiat com caixa e espaços diferentes, um sem marca) e um arquivado.
    await adminX.vistoria.createInspection({ clientName: "Ana Painel", brand: "Fiat", inspectionDate: day(1) });
    await adminX.vistoria.createInspection({ clientName: "Bia Painel", brand: "  FIAT ", inspectionDate: day(2) });
    await adminX.vistoria.createInspection({ clientName: "Caio Painel" });
    const archived = await adminX.vistoria.createInspection({ clientName: "Arquivada Painel", brand: "Honda", inspectionDate: day(3) });
    expect((await adminX.raw("POST", `/inspections/${archived.id}/archive`, { rowVersion: archived.rowVersion })).status).toBe(200);
    // Empresa X — vistoriador: 2 rascunhos.
    await inspectorX.vistoria.createInspection({ clientName: "Davi Painel", brand: "Volkswagen", inspectionDate: day(1) });
    await inspectorX.vistoria.createInspection({ clientName: "Eva Painel", brand: "volkswagen", inspectionDate: day(7) });
    // Empresa Y: uma só.
    await adminY.vistoria.createInspection({ clientName: "Fábio Painel", brand: "Renault", inspectionDate: day(5) });

    envDir = mkdtempSync(path.join(tmpdir(), "torres-painel-env-"));
    cacheDir = mkdtempSync(path.join(tmpdir(), "torres-painel-vite-"));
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
    console.log("[homologação] painel: banco temporário, API com o papel restrito, contas e vistorias prontos");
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

  it("A. cliente do frontend × PostgreSQL: o contrato validado pelo frontend bate com o banco, no escopo de cada sessão", async () => {
    const signal = new AbortController().signal;
    // SUPER_ADMIN da X: a empresa inteira (5 do administrador + vistoriador; a arquivada conta).
    const summaryX = await dashboardSummaryQueryOptions(adminX.dashboard).queryFn({ signal });
    expect(summaryX).toEqual({ scope: "TENANT", inspections: { total: 6, draft: 5, completed: 0, archived: 1 } });
    expect(summaryX.inspections.total).toBe(await ownerCount("X"));
    const monthlyX = await dashboardMonthlyQueryOptions(adminX.dashboard, YEAR).queryFn({ signal });
    expect(monthlyX.months.filter((point) => point.inspections > 0).map((point) => [point.month.slice(5), point.inspections])).toEqual([
      ["01", 2],
      ["02", 1],
      ["03", 1],
      ["07", 1],
    ]);
    expect(await dashboardBrandsQueryOptions(adminX.dashboard).queryFn({ signal })).toEqual({
      scope: "TENANT",
      // "Fiat" e "  FIAT " (aparado pela API) empatam: vale a menor na ordem binária, como no SQL (maiúsculas antes).
      items: [
        { brand: "FIAT", count: 2 },
        { brand: "Volkswagen", count: 2 },
        { brand: "Honda", count: 1 },
      ],
      others: 0,
      unknown: 1,
      total: 6,
    });
    // INSPECTOR: só as dele.
    expect(await inspectorX.dashboard.getSummary()).toEqual({ scope: "OWN", inspections: { total: 2, draft: 2, completed: 0, archived: 0 } });
    expect(await inspectorX.dashboard.getBrands()).toEqual({ scope: "OWN", items: [{ brand: "Volkswagen", count: 2 }], others: 0, unknown: 0, total: 2 });
    // Outra empresa: nada da X.
    expect(await adminY.dashboard.getSummary()).toEqual({ scope: "TENANT", inspections: { total: 1, draft: 1, completed: 0, archived: 0 } });
    expect((await adminY.dashboard.getBrands()).items).toEqual([{ brand: "Renault", count: 1 }]);
    // O frontend recusa ano fora da faixa antes de pedir; o backend recusa identidade na query.
    await expect(adminX.dashboard.getMonthly(1999)).rejects.toBeInstanceOf(RangeError);
    expect((await adminX.raw("GET", `/dashboard/summary?tenantId=${tenants.Y}`)).status).toBe(400);
  });

  it("B. alteração de vistoria reflete nos indicadores na consulta seguinte", async () => {
    const before = await adminX.dashboard.getSummary();
    await inspectorX.vistoria.createInspection({ clientName: "Nova Painel", brand: "Fiat", inspectionDate: day(9) });
    const after = await adminX.dashboard.getSummary();
    expect(after.inspections.total).toBe(before.inspections.total + 1);
    expect(after.inspections.draft).toBe(before.inspections.draft + 1);
    expect((await inspectorX.dashboard.getSummary()).inspections.total).toBe(3);
    expect((await adminX.dashboard.getBrands()).items[0]).toEqual({ brand: "Fiat", count: 3 });
  });

  it("C. Chrome: empresa X, troca para Y e logout com outra conta, sem vazar dados; erro com nova tentativa", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: "America/Sao_Paulo", locale: "pt-BR" });
    const page: Page = await context.newPage();
    const errors: string[] = [];
    const supabase: string[] = [];
    const dashboardRequests: string[] = [];
    let failDashboard = false;
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (/supabase/i.test(url.href)) supabase.push(url.pathname);
      if (url.origin !== viteOrigin) return route.abort();
      if (url.pathname.startsWith(`${V1}/dashboard/`)) {
        dashboardRequests.push(`${url.pathname}${url.search}`);
        // Indisponibilidade simulada SÓ no navegador (a API e o banco não são alterados).
        if (failDashboard) return route.fulfill({ status: 503, json: { error: { code: "SERVICE_UNAVAILABLE", message: "x", requestId: null } } });
      }
      return route.continue();
    });
    page.on("pageerror", (error) => errors.push(error.message));
    // Diagnóstico (P1.7.4a/b): numa espera que falha, o erro traz etapa, cards, alertas, carregamento, texto da tela e a
    // trilha de pedidos/console. As expectativas e os prazos não mudam.
    const diagnostics = watchPage(page, { apiPrefix: V1 });
    const shows = async (text: string | RegExp, timeout = 15_000): Promise<true | string> => {
      const found = await page.getByText(text).filter({ visible: true }).first().waitFor({ timeout }).then(
        () => true as const,
        () => false,
      );
      return found ? true : diagnostics.report(`texto ${String(text)} não apareceu em ${timeout} ms`);
    };
    const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" }).filter({ visible: true });
    const link = (name: string | RegExp) => page.getByRole("link", { name }).filter({ visible: true }).first();
    const CARD_TIMEOUT = 30_000;
    const card = async (title: string): Promise<string> => {
      try {
        const handle = await page.waitForFunction(
          (heading) => {
            const label = [...document.querySelectorAll("main p.ui-microlabel")].find((node) => node.textContent === heading);
            return label?.nextElementSibling?.classList.contains("ui-metric") ? label.nextElementSibling.textContent : null;
          },
          title,
          { timeout: CARD_TIMEOUT },
        );
        return (await handle.jsonValue()) as string;
      } catch (error) {
        throw new Error(await diagnostics.report(`card("${title}") sem valor em ${CARD_TIMEOUT} ms (${error instanceof Error ? error.name : "erro"})`));
      }
    };
    const main = () => page.locator("main").innerText();
    const login = async (email: string) => {
      const field = page.locator("#email").filter({ visible: true });
      await field.waitFor({ timeout: 60_000 });
      const consent = page.getByRole("button", { name: /aceitar|entendi|recusar/i }).first();
      if (await consent.isVisible().catch(() => false)) await consent.click();
      await field.fill(email);
      await page.locator("#password").filter({ visible: true }).fill(PASSWORD);
      const terms = page.locator("form input[type=checkbox]").filter({ visible: true });
      if (!(await terms.isChecked())) await terms.check();
      await button(/Entrar no painel/).click();
    };
    const openDashboard = async () => {
      await page.locator('a[href="/dashboard"]').filter({ visible: true }).first().click();
      await page.getByTestId("dashboard-heading").waitFor({ timeout: 30_000 });
    };

    diagnostics.step("login (duas empresas)");
    await page.goto(`${viteOrigin}/login`, { timeout: 120_000 });
    await login(emails.both);
    diagnostics.step("seleção da empresa X");
    await page.getByRole("button", { name: /^Empresa Painel X/ }).click({ timeout: 30_000 });
    await link(/Trocar de empresa \(atual: Empresa Painel X\)/).waitFor({ timeout: 30_000 });
    diagnostics.step("Dashboard da empresa X");
    await openDashboard();
    expect(await card("Total vistorias")).toBe(String(await ownerCount("X")));
    expect(await card("Em andamento")).toBe(String(await ownerCount("X", "status = 'DRAFT'")));
    expect(await card("Faturamento (ano)")).toBe("Indisponível");
    expect(await shows("Fiat")).toBe(true);
    expect(await main()).not.toMatch(/Renault|Fábio Painel/);

    // Troca para a Y: só a vistoria dela.
    diagnostics.step("troca para a empresa Y");
    await link(/Trocar de empresa/).click();
    await page.getByRole("button", { name: /^Empresa Painel Y/ }).click({ timeout: 30_000 });
    await link(/Trocar de empresa \(atual: Empresa Painel Y\)/).waitFor({ timeout: 30_000 });
    diagnostics.step("Dashboard da empresa Y");
    await openDashboard();
    expect(await card("Total vistorias")).toBe("1");
    expect(await shows("Renault")).toBe(true);
    expect(await main()).not.toMatch(/Fiat|Volkswagen|Ana Painel|Davi Painel/);

    // Indisponibilidade no navegador e nova tentativa: mensagem sem detalhe técnico, depois os dados reais.
    diagnostics.step("indisponibilidade simulada e nova tentativa (empresa Y)");
    failDashboard = true;
    await page.reload();
    await page.getByTestId("dashboard-heading").waitFor({ timeout: 30_000 });
    await page.getByRole("alert").nth(2).waitFor({ timeout: 30_000 });
    expect(await shows("Serviço temporariamente indisponível. Tente novamente em instantes.")).toBe(true);
    failDashboard = false;
    // Um "Tentar novamente" por bloco do Dashboard que falhou (totais, mensal e marcas; as recentes vêm da listagem, que
    // não falha). Cada clique refaz SÓ a consulta do bloco, e o botão dele continua no DOM até a resposta chegar: o
    // próximo clique só acontece depois que o bloco anterior saiu do erro. Contar e clicar sem esperar essa transição
    // clicava de novo num botão prestes a sumir (P1.7.5, primeira homologação: timeout no clique).
    const retryButtons = () => button("Tentar novamente");
    const failedBlocks = await retryButtons().count();
    expect(failedBlocks).toBe(3);
    for (let remaining = failedBlocks - 1; remaining >= 0; remaining -= 1) {
      await retryButtons().first().click();
      try {
        await expect.poll(() => retryButtons().count(), { timeout: 15_000 }).toBe(remaining);
      } catch {
        throw new Error(await diagnostics.report(`nova tentativa: esperados ${remaining} blocos com erro`));
      }
    }
    expect(await page.getByRole("alert").filter({ hasText: "Serviço temporariamente indisponível" }).count()).toBe(0);
    expect(await card("Total vistorias")).toBe("1");
    expect(await shows("Renault")).toBe(true);

    // Logout e o vistoriador da X: só as dele, nada da Y nem do administrador.
    diagnostics.step("logout");
    await button("Abrir menu da conta").first().click();
    await page.getByRole("menuitem", { name: /Sair/ }).click();
    diagnostics.step("login do vistoriador da X");
    await login(emails.inspectorX);
    await page.locator('a[href="/dashboard"]').filter({ visible: true }).first().waitFor({ timeout: 30_000 });
    diagnostics.step("Dashboard do vistoriador da X");
    await openDashboard();
    expect(await card("Suas vistorias")).toBe("3");
    expect(await shows("Seu painel pessoal")).toBe(true);
    expect(await main()).not.toMatch(/Renault|Fábio Painel|Ana Painel|Honda/);

    const storage = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href]));
    expect(storage).not.toMatch(/Renault|Fiat|Volkswagen|Painel/);
    for (const request of dashboardRequests) expect(request).not.toMatch(/tenant|account|responsible/i);
    expect(supabase).toEqual([]);
    expect(errors).toEqual([]);
    await context.close();
    console.log("[homologação] painel: Chrome com empresa X, troca para Y, indisponibilidade e logout conferidos");
  }, 240_000);
});
