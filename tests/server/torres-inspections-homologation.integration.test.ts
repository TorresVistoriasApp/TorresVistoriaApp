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
import { prepareApi } from "../../server/src/startup.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, testDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.6.2 — listagem de vistorias com a API e o PostgreSQL REAIS, num banco TEMPORÁRIO `torres_insptest_<aleatório>`
 * (nunca torres_dev), criado, migrado e removido aqui. Mesmas duas identidades da homologação do MFA
 * (docs/backend-database-roles.md): torres_homolog_mfa administra; torres_homolog_api é a única da API.
 *
 * As vistorias são criadas, arquivadas e excluídas pela própria API. As contas não têm MFA (permitido fora de production).
 * O aplicativo REAL roda no Chrome, servido por um Vite em memória com `envDir` vazio (nenhum .env é lido).
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const apiResolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_API_DATABASE_URL);
const API_ROLE = "torres_homolog_api";
const PASSWORD = "frase-de-homologacao-lista-123";
const V1 = "/api/v1/vistoria";
interface Page {
  items: Array<{ number: number; status: string; clientName: string | null; plate: string | null; inspectionDate: string | null; situation: string | null }>;
  page: { limit: number; offset: number; total: number };
}
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe.skipIf(resolution.status === "absent" || apiResolution.status === "absent")("listagem de vistorias Torres (API e PostgreSQL reais)", () => {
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
  const emails = { adminX: "admin-x@exemplo.test", inspectorX: "vistoriador-x@exemplo.test", adminY: "admin-y@exemplo.test", both: "duas@exemplo.test" };
  let adminX: Session;
  let inspectorX: Session;
  let adminY: Session;

  interface Session {
    list(query?: string): Promise<Page>;
    status(query: string): Promise<number>;
    write(method: "POST" | "DELETE", path: string, body?: unknown): Promise<{ id: string; rowVersion: number }>;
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

  /** Sessão HTTP de uma conta de uma empresa só, pelo login real. */
  async function signIn(email: string): Promise<Session> {
    const writeHeaders = { origin: viteOrigin, "x-torres-request": "1", "content-type": "application/json" };
    const response = await fetch(`${apiOrigin}${V1}/auth/login`, { method: "POST", headers: writeHeaders, body: JSON.stringify({ email, password: PASSWORD }) });
    expect(response.status).toBe(200);
    const cookie = response.headers.getSetCookie().find((line) => line.startsWith("torres_vistoria_sid="))!.split(";", 1)[0]!;
    const identity = (await (await fetch(`${apiOrigin}${V1}/session/identity`, { headers: { cookie } })).json()) as { session: { id: string } };
    const get = (query: string) => fetch(`${apiOrigin}${V1}/inspections${query}`, { headers: { cookie } });
    return {
      list: async (query = "") => {
        const listed = await get(query);
        expect(listed.status).toBe(200);
        return (await listed.json()) as Page;
      },
      status: async (query) => (await get(query)).status,
      write: async (method, target, body = {}) => {
        const written = await fetch(`${apiOrigin}${V1}${target}`, {
          method,
          headers: { ...writeHeaders, cookie, "x-torres-session": identity.session.id },
          body: JSON.stringify(body),
        });
        expect([200, 201, 204], `${method} ${target}`).toContain(written.status);
        return written.status === 204 ? { id: "", rowVersion: 0 } : ((await written.json()) as { id: string; rowVersion: number });
      },
    };
  }

  beforeAll(async () => {
    const admin = requireTestTarget(resolution);
    if (apiResolution.status !== "ok") throw new Error("TORRES_TEST_API_DATABASE_URL recusada pelo helper.");
    const api = apiResolution.target;
    if (api.user !== API_ROLE || api.host !== admin.host || api.port !== admin.port) {
      throw new Error(`Conexão da API fora do contrato: usuário ${API_ROLE}, mesmo host e porta da administrativa.`);
    }
    temp = await createTemporaryDatabase(admin, "insp");
    owner = new pg.Client(temp.clientConfig);
    await owner.connect();
    // Só leitura do catálogo: o papel da API não pode conectar ao banco de desenvolvimento.
    const devAccess = await owner.query<{ can: boolean }>("SELECT has_database_privilege($1, 'torres_dev', 'CONNECT') AS can", [API_ROLE]);
    if (devAccess.rows[0]!.can !== false) throw new Error("O papel da API conseguiria conectar ao torres_dev: abortado antes de qualquer teste.");
    const migrationConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" });
    await runMigrations({ config: migrationConfig.database!, direction: "up", logger: silent });
    await owner.query(`REVOKE CONNECT, TEMPORARY ON DATABASE ${temp.name} FROM PUBLIC`);
    await owner.query(`GRANT CONNECT ON DATABASE ${temp.name} TO ${API_ROLE}`);

    const vitePort = 33_000 + Math.floor(Math.random() * 2_000);
    viteOrigin = `http://127.0.0.1:${vitePort}`;
    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: testDatabaseUrl(api, temp.name),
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
      await owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [id, `Empresa Lista ${label}`]);
    }
    await createAccount(emails.adminX, [["X", "SUPER_ADMIN"]]);
    await createAccount(emails.inspectorX, [["X", "INSPECTOR"]]);
    await createAccount(emails.adminY, [["Y", "SUPER_ADMIN"]]);
    await createAccount(emails.both, [["X", "SUPER_ADMIN"], ["Y", "SUPER_ADMIN"]]);
    [adminX, inspectorX, adminY] = [await signIn(emails.adminX), await signIn(emails.inspectorX), await signIn(emails.adminY)];

    // Empresa X: nº 1 a 26 do administrador, 27 e 28 do vistoriador, 29 arquivada, 30 excluída. Empresa Y: uma.
    for (let i = 1; i <= 26; i += 1) {
      await adminX.write("POST", "/inspections", { clientName: `Cliente X ${i}`, plate: `ABC${1000 + i}`, brand: "Fiat", model: "Argo", inspectionDate: "2026-12-01" });
    }
    await inspectorX.write("POST", "/inspections");
    await inspectorX.write("POST", "/inspections", { clientName: "Ana 100%_real" });
    const archived = await adminX.write("POST", "/inspections", { clientName: "Arquivado", plate: "XYZ0001" });
    await adminX.write("POST", `/inspections/${archived.id}/archive`, { rowVersion: archived.rowVersion });
    const deleted = await adminX.write("POST", "/inspections", { clientName: "Excluído", plate: "DEL0001" });
    await adminX.write("DELETE", `/inspections/${deleted.id}?rowVersion=${deleted.rowVersion}`);
    await adminY.write("POST", "/inspections", { clientName: "Cliente da Y" });
    console.log("[homologação] banco temporário e vistorias prontos");

    envDir = mkdtempSync(path.join(tmpdir(), "torres-insp-env-"));
    cacheDir = mkdtempSync(path.join(tmpdir(), "torres-insp-vite-"));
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

  it("paginação: página, total e ordem do banco; arquivada e excluída fora", async () => {
    const first = await adminX.list("?limit=25&offset=0");
    expect(first.page).toEqual({ limit: 25, offset: 0, total: 28 });
    expect(first.items.map((item) => item.number)).toEqual(Array.from({ length: 25 }, (_, index) => 28 - index));
    const second = await adminX.list("?limit=25&offset=25");
    expect(second.items.map((item) => item.number)).toEqual([3, 2, 1]);
    expect(second.items[2]).toMatchObject({ clientName: "Cliente X 1", plate: "ABC1001", inspectionDate: "2026-12-01", status: "DRAFT", situation: null });
    expect(await adminX.status("?limit=101")).toBe(400);
    expect(await adminX.status("?offset=10001")).toBe(400);
  });

  it("filtros no PostgreSQL: status, começo da placa e trecho do cliente, com % e _ literais", async () => {
    expect((await adminX.list("?status=ARCHIVED")).items.map((item) => item.plate)).toEqual(["XYZ0001"]);
    expect((await adminX.list("?status=COMPLETED")).page.total).toBe(0);
    expect((await adminX.list("?plate=ABC102")).items.map((item) => item.plate)).toEqual(["ABC1026", "ABC1025", "ABC1024", "ABC1023", "ABC1022", "ABC1021", "ABC1020"]);
    expect((await adminX.list("?plate=DEL")).page.total).toBe(0);
    expect((await adminX.list("?clientName=cliente%20x")).page.total).toBe(26);
    expect((await adminX.list(`?clientName=${encodeURIComponent("%_")}`)).items.map((item) => item.clientName)).toEqual(["Ana 100%_real"]);
  });

  it("isolamento: cada empresa vê só a sua, o vistoriador só as dele, e a empresa não é parâmetro", async () => {
    expect((await adminY.list()).items.map((item) => item.clientName)).toEqual(["Cliente da Y"]);
    expect((await inspectorX.list()).items.map((item) => item.number)).toEqual([28, 27]);
    expect((await inspectorX.list("?clientName=cliente%20x")).page.total).toBe(0);
    expect(await adminY.status(`?tenantId=${tenants.X}`)).toBe(400);
  });

  it("Chrome: lista, pagina, filtra e troca de empresa sem mostrar nada da anterior", async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, timezoneId: "America/Sao_Paulo", locale: "pt-BR" });
    const page = await context.newPage();
    const errors: string[] = [];
    const supabase: string[] = [];
    const lists: string[] = [];
    let hold: Promise<void> | null = null;
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (/supabase/i.test(url.href)) supabase.push(url.pathname);
      if (url.origin !== viteOrigin) return route.abort();
      if (url.pathname === `${V1}/inspections`) {
        lists.push(url.search);
        if (hold) {
          const response = await route.fetch();
          await hold;
          return route.fulfill({ response }).catch(() => undefined); // a página pode já ter cancelado
        }
      }
      return route.continue();
    });
    page.on("pageerror", (error) => errors.push(error.message));
    const shows = (text: string | RegExp, timeout = 15_000) =>
      page.getByText(text).filter({ visible: true }).first().waitFor({ timeout }).then(
        () => true,
        () => false,
      );
    const button = (name: string) => page.getByRole("button", { name, exact: true }).filter({ visible: true });
    const items = page.locator('ul[aria-label="Vistorias"] > li');
    const openInspections = () => page.locator('a[href="/vistorias"]').filter({ visible: true }).first().click();

    await page.goto(`${viteOrigin}/login`, { timeout: 120_000 });
    const email = page.locator("#email").filter({ visible: true });
    await email.waitFor({ timeout: 60_000 });
    const consent = page.getByRole("button", { name: /aceitar|entendi|recusar/i }).first();
    if (await consent.isVisible().catch(() => false)) await consent.click();
    await email.fill(emails.both);
    await page.locator("#password").filter({ visible: true }).fill(PASSWORD);
    const terms = page.locator("form input[type=checkbox]").filter({ visible: true });
    if (!(await terms.isChecked())) await terms.check();
    await page.getByRole("button", { name: /Entrar no painel/ }).filter({ visible: true }).click();

    // Duas empresas: o servidor real exige a escolha.
    await page.getByRole("button", { name: /^Empresa Lista X/ }).click({ timeout: 30_000 });
    await page.getByRole("link", { name: /Trocar de empresa \(atual: Empresa Lista X\)/ }).first().waitFor({ timeout: 30_000 });
    await openInspections();
    expect(await shows("Mostrando 1–25 de 28", 30_000)).toBe(true);
    expect(await items.count()).toBe(25);
    expect(await items.nth(1).innerText()).toMatch(/nº 27[\s\S]*Não informado/);
    expect(await items.nth(2).innerText()).toMatch(/ABC1026[\s\S]*Fiat Argo[\s\S]*Cliente X 26[\s\S]*01\/12\/2026/);
    await button("Próxima").click();
    expect(await shows("Mostrando 26–28 de 28")).toBe(true);
    await page.getByLabel("Começo da placa").fill("abc-102");
    await button("Buscar").click();
    expect(await shows("Mostrando 1–7 de 7")).toBe(true);
    await button("Limpar filtros").click();
    await button("Arquivada").click();
    expect(await shows("Mostrando 1–1 de 1")).toBe(true);
    expect(await items.first().innerText()).toContain("XYZ0001");
    console.log("[homologação] Chrome: lista, paginação e filtros conferidos");

    // Troca com uma resposta da empresa X ainda a caminho.
    let release!: () => void;
    hold = new Promise((resolve) => (release = resolve));
    await button("Rascunho").click();
    expect(await shows("Carregando vistorias…")).toBe(true);
    await page.evaluate(() => {
      const seen: string[] = [];
      Object.assign(window, { seen });
      new MutationObserver(() => seen.push(document.body.innerText)).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    await page.getByRole("link", { name: /Trocar de empresa/ }).first().click();
    hold = null;
    await page.getByRole("button", { name: /^Empresa Lista Y/ }).click({ timeout: 30_000 });
    await page.getByRole("link", { name: /Trocar de empresa \(atual: Empresa Lista Y\)/ }).first().waitFor({ timeout: 30_000 });
    release();
    await openInspections();
    expect(await shows("Cliente da Y")).toBe(true);
    expect(await items.count()).toBe(1);
    const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen.join("\n"));
    expect(seen).toContain("Cliente da Y");
    expect(/Cliente X|ABC10|XYZ0001/.test(seen), "dado da empresa X visível após a troca").toBe(false);

    expect(lists.length).toBeGreaterThan(5);
    expect(lists.filter((query) => /tenant|responsible|account/i.test(query))).toEqual([]);
    expect(supabase).toEqual([]);
    expect(errors).toEqual([]);
    await context.close();
  }, 240_000);
});
