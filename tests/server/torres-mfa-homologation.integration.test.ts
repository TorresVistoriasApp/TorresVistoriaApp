import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import pg from "pg";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { prepareApi } from "../../server/src/startup.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { verifyRuntimeDatabaseRole } from "../../server/src/infra/database/runtime-role-guard.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import type { Database } from "../../server/src/infra/database/postgres.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { decodeBase32 } from "../../server/src/modules/auth/mfa/base32.ts";
import { MFA_CHALLENGE_MAX_ATTEMPTS } from "../../server/src/modules/auth/mfa/mfa-challenge-repository.ts";
import { createMfaService, type MfaService } from "../../server/src/modules/auth/mfa/mfa-service.ts";
import { mfaSubjectOf } from "../../server/src/modules/auth/mfa/mfa-subject.ts";
import { totpAt, totpStep } from "../../server/src/modules/auth/mfa/totp.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { loadPrincipal, principalPolicyFor } from "../../server/src/modules/auth/principal/load-principal.ts";
import type { SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { fakeIndexedDb, fakeLocalStorage } from "../helpers/fake-browser-storage";
import { fakeMfaKeyEntry, fakeMfaKeyRing } from "./support/mfa-keys.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, testDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.5.3.7 — homologação do MFA Torres com a API e o PostgreSQL REAIS, num banco TEMPORÁRIO
 * `torres_mfhmtest_<aleatório>` (nunca torres_dev), removido ao final. Roda só pelo runner aprovado.
 *
 * - DUAS identidades, como em produção:
 *   - administração (`TORRES_TEST_DATABASE_URL`, papel temporário torres_homolog_mfa): cria e remove o banco
 *     temporário, aplica as migrations (fica dono de tudo) e só LÊ estado nas conferências dos testes;
 *   - API (`TORRES_TEST_API_DATABASE_URL`, papel temporário torres_homolog_api): login próprio, membro de
 *     torres_runtime com herança, SEM troca de papel. É a única identidade da API e do cadastro do MFA.
 *   O banco temporário é fechado para PUBLIC e aberto só para o papel da API (CONNECT). A suíte aborta se
 *   esse papel puder conectar ao torres_dev.
 * - API: `prepareApi`, o MESMO caminho do `main.ts`: monta, roda `verifyRuntimeDatabaseRole` e só sobe se a
 *   verificação APROVAR sem nenhuma recusa. Depois escuta em 127.0.0.1 numa porta livre. Nenhum serviço
 *   simulado: login, MFA, elevação, N4 e vistorias são os reais.
 *   Histórico: a primeira versão usava UMA credencial com `options=-c role=torres_runtime`; a verificação
 *   recusava (`role_switched`, corretamente), e a API subia por `buildApp` sem ela. Com o papel próprio da
 *   API essa exceção deixou de existir.
 * - Contas e fatores: criados SÓ neste banco, com o serviço REAL de cadastro do MFA. Chaves do MFA fictícias
 *   (support/mfa-keys.ts); os códigos TOTP são calculados aqui a partir do segredo do cadastro, como um
 *   aplicativo autenticador faria. Nada disso existe fora do processo de teste.
 * - Frontend: os módulos REAIS (cliente, controlador, identidade, elevação) em "abas" deste processo, e o
 *   aplicativo REAL no Chrome, servido por um Vite em memória com `envDir` vazio (nenhum .env é lido) e
 *   proxy para a API.
 * - Prazos reais: o desafio expira em 5 min e a elevação em 10 min, sem alterar o banco. Os relógios
 *   começam no início da suíte e são conferidos no último teste.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const apiResolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_API_DATABASE_URL);
const RUNTIME_GROUP = "torres_runtime";
/** Papel de login da API na homologação (fixo; o runner também o exige). */
const API_ROLE = "torres_homolog_api";
/** Hosts externos que o aplicativo pede e que o teste registra sem falhar: fontes do Google, nos dois modos. */
const FONT_HOSTS = /^fonts\.(googleapis|gstatic)\.com$/;
const PASSWORD = "frase-de-homologacao-mfa-123";
const STEP_MS = 30_000;
const KEYS_ENV = {
  MFA_ENCRYPTION_KEYS: fakeMfaKeyEntry(1, 31),
  MFA_ENCRYPTION_KEY_VERSION: "1",
  MFA_RECOVERY_HMAC_KEYS: fakeMfaKeyEntry(1, 41),
  MFA_RECOVERY_HMAC_KEY_VERSION: "1",
};
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const CHALLENGE_TTL_MS = 5 * 60_000;
const ELEVATION_TTL_MS = 10 * 60_000;
const MARGIN_MS = 15_000;

type Kind = "SUPER_ADMIN" | "INSPECTOR";
interface Account {
  id: string;
  email: string;
  tenants: string[];
  secret: Buffer | null;
  recovery: string[];
  lastStep: number;
}

describe.skipIf(resolution.status === "absent")("homologação do MFA Torres (API e PostgreSQL reais)", () => {
  let temp: TemporaryDatabase;
  let owner: pg.Client;
  let runtimeDb: Database;
  let app: FastifyInstance;
  let apiOrigin: string;
  let vite: ViteDevServer;
  let viteOrigin: string;
  let browser: Browser;
  let envDir: string;
  let cacheDir: string;
  let config: ApiConfig;
  let enrollment: MfaService;
  let passwordHash: string;
  const apiLogs: string[] = [];
  /** Valores sensíveis efetivamente usados, por categoria, para o teste de sigilo. Nunca impressos (só quantidades). */
  const sensitive = {
    senha: new Set<string>(),
    totp: new Set<string>(),
    codigoErrado: new Set<string>(),
    digitado: new Set<string>(),
    recuperacao: new Set<string>(),
    segredoAutenticador: new Set<string>(),
    tokenSessao: new Set<string>(),
    tokenDesafio: new Set<string>(),
  };
  const remember = (kind: keyof typeof sensitive, value: string): string => {
    sensitive[kind].add(value);
    return value;
  };
  /** Token REAL de um `Set-Cookie` da API (sessão ou desafio). Cookie apagado (valor vazio) não é token. */
  const rememberCookie = (line: string): void => {
    const pair = line.split(";", 1)[0]!;
    const [name, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
    if (value === "") return;
    if (name === "torres_vistoria_sid") remember("tokenSessao", value);
    if (name === "torres_vistoria_mfa") remember("tokenDesafio", value);
  };
  const realFetch = globalThis.fetch;
  const tenants = { X: randomUUID(), Y: randomUUID() };
  const accounts = new Map<string, Account>();
  /** Probes dos prazos reais, iniciados no beforeAll. */
  let clockStart = 0;
  const probes: { elevated?: Tab; challenged?: Tab; page?: Page } = {};

  // ---------------------------------------------------------------- banco e contas

  const dbNow = async () => Number((await owner.query<{ ms: number }>("SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS ms")).rows[0]!.ms);

  /** Próximo código do autenticador: passo ainda não usado, dentro da tolerância de ±1 passo do servidor. */
  async function totp(email: string): Promise<string> {
    const account = accounts.get(email)!;
    for (;;) {
      const now = await dbNow();
      const step = Math.max(account.lastStep + 1, totpStep(now) - 1);
      if (step <= totpStep(now) + 1) {
        account.lastStep = step;
        return remember("totp", totpAt(account.secret!, step * STEP_MS));
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  /** Código que não vale agora para a conta. */
  async function wrongCode(email: string): Promise<string> {
    const account = accounts.get(email)!;
    const now = await dbNow();
    const valid = new Set([-2, -1, 0, 1, 2].map((delta) => totpAt(account.secret!, now + delta * STEP_MS)));
    return remember("codigoErrado", ["000000", "111111", "222222", "333333", "444444", "555555"].find((code) => !valid.has(code))!);
  }

  async function createAccount(label: string, roles: Array<[keyof typeof tenants, Kind]>, mfa: boolean): Promise<Account> {
    const id = randomUUID();
    const email = `mfhm-${label}-${randomBytes(3).toString("hex")}@exemplo.test`;
    await owner.query(
      "INSERT INTO iam.accounts (id, email, password_hash, password_algo, password_changed_at) VALUES ($1, $2, $3, 'argon2id', now() - interval '1 day')",
      [id, email, passwordHash],
    );
    for (const [tenant, role] of roles) {
      await owner.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [id, tenants[tenant], role]);
    }
    const account: Account = { id, email, tenants: roles.map(([tenant]) => tenants[tenant]), secret: null, recovery: [], lastStep: -1 };
    accounts.set(email, account);
    if (mfa) await enroll(account);
    return account;
  }

  /** Cadastro do TOTP pelo serviço REAL, numa sessão só para isso, revogada em seguida. */
  async function enroll(account: Account): Promise<void> {
    const tenantId = account.tenants[0]!;
    const row = (
      await owner.query<{ id: string; family_id: string; idle_expires_at: Date; absolute_expires_at: Date }>(
        `INSERT INTO iam.sessions (account_id, token_hash, principal_type, active_tenant_id, idle_expires_at, absolute_expires_at)
         VALUES ($1, $2, 'TENANT_MEMBER', $3, now() + interval '30 minutes', now() + interval '12 hours')
         RETURNING id, family_id, idle_expires_at, absolute_expires_at`,
        [account.id, randomBytes(32), tenantId],
      )
    ).rows[0]!;
    const session: SessionPrincipal = {
      sessionId: row.id,
      accountId: account.id,
      familyId: row.family_id,
      product: "vistoria",
      principalType: "TENANT_MEMBER",
      activeTenantId: tenantId,
      tenantMembershipVerified: false,
      mfaVerifiedAt: null,
      idleExpiresAt: row.idle_expires_at,
      absoluteExpiresAt: row.absolute_expires_at,
    };
    const resolved = await loadPrincipal(runtimeDb, session, principalPolicyFor("test"));
    if (!resolved.ok) throw new Error(`loadPrincipal recusou a conta de teste (${resolved.reason}).`);
    const subject = mfaSubjectOf({ auth: { product: "vistoria", session, principal: resolved.principal } } as unknown as FastifyRequest);
    const started = await enrollment.startEnrollment(subject, { ip: "127.0.0.1" });
    account.secret = Buffer.from(decodeBase32(remember("segredoAutenticador", started.manualEntryKey.reveal())));
    const confirmed = await enrollment.confirmEnrollment(subject, { ip: "127.0.0.1", code: await totp(account.email) });
    account.recovery = [...confirmed.recoveryCodes.reveal()];
    for (const code of account.recovery) {
      remember("recuperacao", code);
      remember("recuperacao", code.replaceAll("-", ""));
    }
    await owner.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1", [row.id]);
  }

  const activeSessions = async (account: Account) =>
    (await owner.query<{ n: number; verified: number }>(
      "SELECT count(*)::int AS n, count(mfa_verified_at)::int AS verified FROM iam.sessions WHERE account_id = $1 AND revoked_at IS NULL",
      [account.id],
    )).rows[0]!;
  const sessionRow = async (sessionId: string) =>
    (await owner.query<{ revoked_at: Date | null; revoked_reason: string | null }>("SELECT revoked_at, revoked_reason FROM iam.sessions WHERE id = $1", [sessionId])).rows[0]!;
  const openElevations = async (sessionId: string) =>
    (await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.session_mfa_elevations WHERE session_id = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp()", [sessionId])).rows[0]!.n;

  // ---------------------------------------------------------------- "abas" com o frontend real

  /**
   * Um "navegador" (pote de cookies). Cada um fala com a API por uma origem fictícia própria
   * (`http://navegador-N.invalid`), que o despachante abaixo troca pela API real: assim abas de navegadores
   * diferentes não dividem cookies, e abas do mesmo navegador dividem, como no Chrome.
   */
  interface Jar {
    origin: string;
    cookies: Map<string, { value: string; path: string }>;
    hold: { path: string; until: Promise<void>; reached: () => void } | null;
  }
  const jars = new Map<string, Jar>();
  const newJar = (): Jar => {
    const jar: Jar = { origin: `http://navegador-${jars.size + 1}.invalid`, cookies: new Map(), hold: null };
    jars.set(jar.origin, jar);
    return jar;
  };

  /** Cookies por caminho, `Origin` nas escritas, rede REAL até a API. */
  async function dispatch(url: string, init: RequestInit) {
    const requested = new URL(url);
    const jar = jars.get(requested.origin);
    if (!jar) throw new TypeError("Origem de navegador desconhecida.");
    const target = new URL(`${apiOrigin}${requested.pathname}${requested.search}`);
    const cookies = [...jar.cookies].filter(([, cookie]) => target.pathname.startsWith(cookie.path));
    const headers = new Headers(init.headers);
    if (init.method && init.method !== "GET") headers.set("origin", viteOrigin);
    if (cookies.length) headers.set("cookie", cookies.map(([name, cookie]) => `${name}=${cookie.value}`).join("; "));
    const { cache: _cache, credentials: _credentials, ...rest } = init;
    const response = await realFetch(target, { ...rest, headers });
    for (const line of response.headers.getSetCookie()) {
      rememberCookie(line);
      const [pair = "", ...attributes] = line.split(/;\s*/);
      const [name = "", value = ""] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
      const cookiePath = attributes.find((attribute) => /^path=/i.test(attribute))?.slice(5) ?? "/";
      if (attributes.some((attribute) => /^max-age=0$/i.test(attribute))) jar.cookies.delete(name);
      else jar.cookies.set(name, { value, path: cookiePath });
    }
    if (jar.hold && target.pathname.endsWith(jar.hold.path)) {
      jar.hold.reached();
      await jar.hold.until;
    }
    return response;
  }

  /** O servidor processa; a resposta só chega à aba quando o teste soltar. */
  function holdResponse(jar: Jar, pathSuffix: string) {
    let release!: () => void;
    let reached!: () => void;
    const arrived = new Promise<void>((resolve) => (reached = resolve));
    jar.hold = { path: pathSuffix, until: new Promise((resolve) => (release = resolve)), reached };
    return {
      arrived,
      release: () => {
        jar.hold = null;
        release();
      },
    };
  }

  type Tab = Awaited<ReturnType<typeof openTab>>;

  async function openTab(jar: Jar) {
    // Os clientes leem a origem ao serem criados (todos abaixo, antes de qualquer outra aba).
    vi.stubEnv("VITE_TORRES_API_BASE_URL", jar.origin);
    vi.resetModules();
    const [{ createTorresAuthRuntime }, { createTorresAuthBindings }, api, mfa, forms, { torresErrorKind }, storage] = await Promise.all([
      import("@/app/torres/torres-auth-runtime"),
      import("@/app/torres/torres-auth-session"),
      import("@/infra/torres-api"),
      import("@/app/torres/torres-mfa"),
      import("@/app/torres/torres-forms"),
      import("@/core/auth/torres"),
      import("@/shared/lib/session-storage"),
    ]);
    const runtime = createTorresAuthRuntime();
    const bindings = createTorresAuthBindings(runtime, api.createTorresAuthApi());
    const { actions } = bindings;
    const client = api.createTorresApiClient();
    const identify = async () => {
      const state = runtime.controller.getState();
      return state.status === "authenticated" ? actions.getIdentity(state.session) : null;
    };
    const outcome = (promise: Promise<unknown>) =>
      promise.then(
        () => "ok",
        (error: unknown) => (error instanceof mfa.TorresElevationCancelledError ? "cancelled" : `${torresErrorKind(error)}:${(error as { status?: number }).status ?? "-"}`),
      );
    const asked: string[] = [];
    let answer: (() => Promise<string | null>) | null = null;
    const withElevation = mfa.createWithElevation({
      currentSession: api.currentTorresSession,
      ask: async () => {
        asked.push("pergunta");
        const code = answer ? await answer() : null;
        if (code === null) return false;
        return (await mfa.attemptElevation(actions.elevateMfa, mfa.toMfaProof("totp", code)!)).status === "elevated";
      },
    });
    const tab = {
      runtime, actions, identify, outcome, asked, client, mfa,
      status: () => runtime.controller.getState().status,
      challenge: () => runtime.controller.getMfaChallenge(),
      sessionId: () => storage.currentStorageContext().sessionId,
      context: () => storage.currentStorageContext(),
      /** Senha. Com MFA, para no desafio. */
      password: async (email: string, password = PASSWORD) => {
        await actions.login({ email, password: remember("senha", password) });
        return identify();
      },
      /** Código do login: `null` se entrou; senão, a mensagem que a tela mostraria. */
      code: async (text: string, type: "totp" | "recovery_code" = "totp") => {
        try {
          const proof = mfa.toMfaProof(type, remember("digitado", text))!;
          remember("digitado", proof.code); // forma enviada ao servidor (sem espaços nem hífens)
          await actions.verifyMfa(proof);
        } catch (error) {
          return forms.describeMfaLoginError(error);
        }
        await identify();
        return null;
      },
      /** Responde à confirmação de elevação com este gerador de código (`null`: cancelar). */
      answerWith: (next: (() => Promise<string | null>) | null) => void (answer = next),
      createInspection: () =>
        client.request("POST", "/vistoria/inspections", { body: {}, parse: (body) => body as { id: string; rowVersion: number } }),
      removeInspection: (inspection: { id: string; rowVersion: number }) =>
        client.request("DELETE", `/vistoria/inspections/${inspection.id}`, { query: { rowVersion: inspection.rowVersion } }),
      elevated: <T>(operation: () => Promise<T>) => outcome(withElevation(operation)),
    };
    await runtime.controller.start();
    return tab;
  }

  /** Conta com MFA já dentro, em aba própria. */
  async function signedIn(email: string, jar = newJar()) {
    const tab = await openTab(jar);
    await tab.password(email);
    expect(await tab.code(await totp(email))).toBeNull();
    return tab;
  }

  // ---------------------------------------------------------------- Chrome

  async function newPage(): Promise<{ page: Page; errors: string[]; external: string[]; requests: string[] }> {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    const errors: string[] = [];
    const external: string[] = [];
    const requests: string[] = [];
    await context.route("**/*", (route) => {
      const url = new URL(route.request().url());
      requests.push(url.href);
      if (url.origin !== viteOrigin) {
        external.push(url.host);
        return route.abort();
      }
      return route.continue();
    });
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error" && !/Failed to load resource/.test(message.text())) errors.push(message.text());
    });
    return { page, errors, external, requests };
  }
  const visible = (page: Page, text: string | RegExp) => page.getByText(text).filter({ visible: true }).first();
  const shows = (page: Page, text: string | RegExp, timeout = 15_000) => visible(page, text).waitFor({ timeout }).then(() => true, () => false);
  const codeField = (page: Page) => page.getByLabel(/^Código (do autenticador|de recuperação)$/).filter({ visible: true });
  async function typeCode(page: Page, code: string) {
    await codeField(page).fill(remember("digitado", code));
    await page.getByRole("button", { name: "Confirmar código" }).filter({ visible: true }).click();
  }
  async function browserLogin(page: Page, email: string) {
    await page.goto(`${viteOrigin}/login`, { timeout: 120_000 });
    const consent = page.getByRole("button", { name: /aceitar|entendi|recusar/i }).first();
    if (await consent.isVisible().catch(() => false)) await consent.click();
    await page.locator("#email").filter({ visible: true }).fill(email);
    await page.locator("#password").filter({ visible: true }).fill(remember("senha", PASSWORD));
    const terms = page.locator("form input[type=checkbox]").filter({ visible: true });
    if (!(await terms.isChecked())) await terms.check();
    await page.getByRole("button", { name: /Entrar no painel/ }).filter({ visible: true }).click();
  }

  // ---------------------------------------------------------------- montagem

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "mfhm");
    owner = new pg.Client(temp.clientConfig);
    await owner.connect();
    // Papel da API: mesmo destino do administrativo, usuário fixo. A senha nunca aparece em mensagem.
    if (apiResolution.status !== "ok") throw new Error("TORRES_TEST_API_DATABASE_URL ausente ou recusada pelo helper.");
    const admin = requireTestTarget(resolution);
    const api = apiResolution.target;
    if (api.user !== API_ROLE || api.host !== admin.host || api.port !== admin.port) {
      throw new Error(`Conexão da API fora do contrato: usuário ${API_ROLE}, mesmo host e porta da administrativa.`);
    }
    const group = await owner.query<{ rolcanlogin: boolean }>("SELECT r.rolcanlogin FROM pg_roles r WHERE r.rolname = $1", [RUNTIME_GROUP]);
    if (group.rows.length === 0 || group.rows[0]!.rolcanlogin) throw new Error("Pré-condição P1.5.1: torres_runtime existe e é NOLOGIN.");
    // Só leitura do catálogo: o papel da API não pode conectar ao banco de desenvolvimento.
    const devAccess = await owner.query<{ can: boolean }>("SELECT has_database_privilege($1, 'torres_dev', 'CONNECT') AS can", [API_ROLE]);
    if (devAccess.rows[0]!.can !== false) throw new Error("O papel da API conseguiria conectar ao torres_dev: abortado antes de qualquer teste.");
    const migrationConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" });
    await runMigrations({ config: migrationConfig.database!, direction: "up", logger: silent });
    // Só neste banco temporário (nome validado pelo helper): fechado para PUBLIC, aberto só ao papel da API.
    await owner.query(`REVOKE CONNECT, TEMPORARY ON DATABASE ${temp.name} FROM PUBLIC`);
    await owner.query(`GRANT CONNECT ON DATABASE ${temp.name} TO ${API_ROLE}`);

    // Vite numa porta livre do loopback; a API libera só essa origem.
    const vitePort = 31_000 + Math.floor(Math.random() * 2_000);
    viteOrigin = `http://127.0.0.1:${vitePort}`;
    config = loadConfig({
      NODE_ENV: "test",
      API_LOG_LEVEL: "info",
      DATABASE_URL: testDatabaseUrl(apiTarget(), temp.name),
      DATABASE_TLS: "disable",
      AUTH_VISTORIA_ORIGINS: viteOrigin,
      AUTH_CONSULTA_ORIGINS: "http://127.0.0.1:1",
      ...KEYS_ENV,
    });
    // Mesmo caminho do main.ts: a verificação real do papel de execução precisa APROVAR (RuntimeRoleRejectedError senão).
    app = await prepareApi(config, {
      buildApp: (options) => buildApp({ ...options, logDestination: { write: (chunk) => void apiLogs.push(chunk) } }),
      verifyDatabaseRole: verifyRuntimeDatabaseRole,
    });
    if (!app.db) throw new Error("API sem conexão com o banco.");
    runtimeDb = app.db;
    // Prova explícita, na mesma conexão da API: aprovada, sem nenhuma recusa.
    expect(await verifyRuntimeDatabaseRole(runtimeDb)).toEqual({ ok: true });
    const identity = await runtimeDb.query<{ session_user: string; current_user: string }>("SELECT session_user::text, current_user::text");
    expect(identity.rows[0]).toEqual({ session_user: API_ROLE, current_user: API_ROLE });
    await app.listen({ host: "127.0.0.1", port: 0 });
    apiOrigin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

    enrollment = createMfaService({
      db: runtimeDb,
      keys: { encryptionKeys: fakeMfaKeyRing(1, [1, 31]), recoveryHmacKeys: fakeMfaKeyRing(1, [1, 41]) },
      attemptKeys: createAttemptKeys(new Secret(Buffer.from("chave-ficticia-de-homologacao-p1537-0000000001"))),
    });
    passwordHash = await createPasswordHasher({ config: config.passwordHashing }).hash(PASSWORD);
    for (const [label, id] of Object.entries(tenants)) {
      await owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [id, `Empresa Homologação ${label}`]);
    }

    // Frontend em modo Torres. Sem .env: envDir vazio; cache do Vite fora do repositório.
    vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
    vi.stubGlobal("fetch", dispatch);
    vi.stubGlobal("indexedDB", fakeIndexedDb());
    vi.stubGlobal("localStorage", fakeLocalStorage(new Map()));
    envDir = mkdtempSync(path.join(tmpdir(), "torres-mfhm-env-"));
    cacheDir = mkdtempSync(path.join(tmpdir(), "torres-mfhm-vite-"));
    vite = await createServer({
      configFile: path.resolve(__dirname, "../../vite.config.ts"),
      root: path.resolve(__dirname, "../.."),
      envDir,
      cacheDir,
      logLevel: "error",
      server: {
        host: "127.0.0.1",
        port: vitePort,
        strictPort: true,
        hmr: false,
        proxy: {
          "/api": {
            target: apiOrigin,
            changeOrigin: false,
            // Tokens entregues ao Chrome: lidos da resposta real da API, que a página não vê (HttpOnly).
            configure: (proxy) => void proxy.on("proxyRes", (response) => response.headers["set-cookie"]?.forEach(rememberCookie)),
          },
        },
      },
    });
    await vite.listen();
    browser = await chromium.launch({ channel: "chrome", headless: true });

    // Prazos reais: começam agora.
    await createAccount("elevada", [["X", "SUPER_ADMIN"]], true);
    await createAccount("expira", [["X", "SUPER_ADMIN"]], true);
    await createAccount("expira-chrome", [["X", "SUPER_ADMIN"]], true);
    clockStart = Date.now();
    probes.elevated = await signedIn(emailOf("elevada"));
    probes.challenged = await openTab(newJar());
    expect(await probes.challenged.password(emailOf("expira"))).toBeNull();
    const chrome = await newPage();
    probes.page = chrome.page;
    await browserLogin(chrome.page, emailOf("expira-chrome"));
    expect(await shows(chrome.page, "Confirme o acesso", 120_000)).toBe(true);
  }, 300_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const steps: Array<() => Promise<unknown>> = [
      async () => browser?.close(),
      async () => vite?.close(),
      // A conexão da API é da própria API: fechá-la fecha a conexão.
      async () => app?.close(),
      async () => owner?.end(),
      async () => temp?.drop(),
    ];
    const failures: unknown[] = [];
    for (const step of steps) await step().catch((error: unknown) => failures.push(error));
    for (const dir of [envDir, cacheDir]) if (dir) rmSync(dir, { recursive: true, force: true });
    if (failures.length) throw failures[0];
  }, 120_000);

  const apiTarget = () => {
    if (apiResolution.status !== "ok") throw new Error("TORRES_TEST_API_DATABASE_URL ausente.");
    return apiResolution.target;
  };

  /** Vistoria ainda não excluída? Lida como dono DENTRO do contexto da empresa (a RLS FORÇADA vale também para o dono). */
  async function inspectionKept(tenantId: string, id: string): Promise<boolean> {
    await owner.query("BEGIN");
    try {
      await owner.query(SET_TENANT_CONTEXT_SQL, [tenantId]);
      const rows = (await owner.query<{ deleted_at: Date | null }>("SELECT deleted_at FROM vistoria.inspections WHERE id = $1", [id])).rows;
      if (rows.length !== 1) throw new Error("Vistoria não encontrada no contexto da empresa.");
      return rows[0]!.deleted_at === null;
    } finally {
      await owner.query("COMMIT");
    }
  }

  const emailOf = (label: string) => [...accounts.values()].find((account) => account.email.startsWith(`mfhm-${label}-`))!.email;

  // ---------------------------------------------------------------- login

  it("1. conta sem MFA entra só com a senha (fora de production)", async () => {
    const account = await createAccount("sem-mfa", [["X", "INSPECTOR"]], false);
    const tab = await openTab(newJar());
    expect((await tab.password(account.email))!.account.id).toBe(account.id);
    expect(tab.challenge()).toBeNull();
    expect(await activeSessions(account)).toEqual({ n: 1, verified: 0 });
  }, 60_000);

  it("2, 3 e 9. conta com MFA: a senha não cria sessão; o TOTP correto cria, com MFA verificado e elevação inicial", async () => {
    const account = await createAccount("totp", [["X", "SUPER_ADMIN"]], true);
    const jar = newJar();
    const tab = await openTab(jar);
    expect(await tab.password(account.email)).toBeNull();
    expect(tab.status()).toBe("unauthenticated");
    expect(tab.challenge()).not.toBeNull();
    expect(await activeSessions(account)).toEqual({ n: 0, verified: 0 });
    expect([...jar.cookies.keys()]).toEqual(["torres_vistoria_mfa"]);

    expect(await tab.code(await totp(account.email))).toBeNull();
    expect(tab.status()).toBe("authenticated");
    expect(await activeSessions(account)).toEqual({ n: 1, verified: 1 });
    expect(jar.cookies.has("torres_vistoria_mfa")).toBe(false);
    expect(await openElevations(tab.sessionId()!)).toBe(1);
  }, 60_000);

  it("4. TOTP incorreto: recusado, sem sessão; o correto entra em seguida", async () => {
    const account = await createAccount("totp-errado", [["X", "SUPER_ADMIN"]], true);
    const tab = await openTab(newJar());
    await tab.password(account.email);
    expect(await tab.code(await wrongCode(account.email))).toMatch(/Código inválido/);
    expect(tab.status()).toBe("unauthenticated");
    expect(await activeSessions(account)).toEqual({ n: 0, verified: 0 });
    expect(await tab.code(await totp(account.email))).toBeNull();
    expect(tab.status()).toBe("authenticated");
  }, 60_000);

  it("5 e 6. código de recuperação válido entra uma vez; reutilizado ou inventado é recusado", async () => {
    const account = await createAccount("recuperacao", [["X", "SUPER_ADMIN"]], true);
    const [first] = account.recovery;
    const tab = await openTab(newJar());
    await tab.password(account.email);
    expect(await tab.code(first!.toLowerCase().replaceAll("-", " "), "recovery_code")).toBeNull();
    expect(tab.status()).toBe("authenticated");
    await tab.actions.logout();
    expect(tab.status()).toBe("unauthenticated");

    await tab.password(account.email);
    expect(await tab.code(first!, "recovery_code")).toMatch(/Código inválido, já usado/);
    expect(await tab.code("ZZZZ-ZZZZ-ZZZZ", "recovery_code")).toMatch(/Código inválido/);
    expect(tab.status()).toBe("unauthenticated");
    expect(await activeSessions(account)).toEqual({ n: 0, verified: 0 });
    const used = await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.mfa_recovery_codes WHERE account_id = $1 AND used_at IS NOT NULL", [account.id]);
    expect(used.rows[0]!.n).toBe(1);
  }, 60_000);

  it("8. limite de tentativas: o desafio acaba na 5ª recusa; depois a conta fica bloqueada mesmo com o código certo", async () => {
    const account = await createAccount("limite", [["X", "SUPER_ADMIN"]], true);
    const tab = await openTab(newJar());
    await tab.password(account.email);
    for (let attempt = 1; attempt < MFA_CHALLENGE_MAX_ATTEMPTS; attempt += 1) expect(await tab.code(await wrongCode(account.email))).toMatch(/Código inválido/);
    expect(await tab.code(await wrongCode(account.email))).toMatch(/Limite de tentativas/);
    expect(tab.challenge()).toBeNull();

    await tab.password(account.email);
    expect(await tab.code(await totp(account.email))).toMatch(/^Muitas tentativas\. Aguarde \d+ segundos/);
    expect(tab.status()).toBe("unauthenticated");
    expect(await activeSessions(account)).toEqual({ n: 0, verified: 0 });
    const lockout = await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.auth_events WHERE account_id = $1 AND event = 'mfa_lockout'", [account.id]);
    expect(lockout.rows[0]!.n).toBeGreaterThanOrEqual(1);
  }, 60_000);

  // ---------------------------------------------------------------- elevação

  it("10. elevação: a do login vale; numa sessão sem elevação, a operação privilegiada só roda depois do TOTP", async () => {
    const tab = probes.elevated!;
    const first = await tab.createInspection();
    expect(await tab.elevated(() => tab.removeInspection(first))).toBe("ok");
    expect(tab.asked).toEqual([]);

    const account = await createAccount("duas-empresas", [["X", "SUPER_ADMIN"], ["Y", "SUPER_ADMIN"]], true);
    const other = await signedIn(account.email);
    await other.actions.switchTenant(tenants.X);
    await other.identify();
    const inspection = await other.createInspection();
    expect(await openElevations(other.sessionId()!)).toBe(0);
    other.answerWith(() => totp(account.email));
    expect(await other.elevated(() => other.removeInspection(inspection))).toBe("ok");
    expect(other.asked).toHaveLength(1);
    expect(await openElevations(other.sessionId()!)).toBe(1);
  }, 120_000);

  it("11. operação privilegiada sem elevação é recusada; código errado ou cancelamento não executam", async () => {
    const account = await createAccount("sem-elevacao", [["X", "SUPER_ADMIN"], ["Y", "SUPER_ADMIN"]], true);
    const tab = await signedIn(account.email);
    await tab.actions.switchTenant(tenants.X);
    await tab.identify();
    const inspection = await tab.createInspection();
    expect(await tab.outcome(tab.removeInspection(inspection))).toBe("forbidden:403");
    tab.answerWith(() => wrongCode(account.email));
    expect(await tab.elevated(() => tab.removeInspection(inspection))).toBe("cancelled");
    tab.answerWith(null);
    expect(await tab.elevated(() => tab.removeInspection(inspection))).toBe("cancelled");
    expect(await inspectionKept(tenants.X, inspection.id)).toBe(true);
    expect(await openElevations(tab.sessionId()!)).toBe(0);
  }, 120_000);

  it("13. logout: a sessão é revogada no banco com as elevações, e o cookie antigo não vale mais", async () => {
    const account = await createAccount("logout", [["X", "SUPER_ADMIN"]], true);
    const jar = newJar();
    const tab = await signedIn(account.email, jar);
    const sessionId = tab.sessionId()!;
    const oldCookie = jar.cookies.get("torres_vistoria_sid")!.value;
    expect(await openElevations(sessionId)).toBe(1);
    await tab.actions.logout();
    expect(tab.status()).toBe("unauthenticated");
    expect((await sessionRow(sessionId)).revoked_at).not.toBeNull();
    expect(await openElevations(sessionId)).toBe(0);
    const replay = await realFetch(`${apiOrigin}/api/v1/vistoria/session/identity`, { headers: { cookie: `torres_vistoria_sid=${oldCookie}` } });
    expect(replay.status).toBe(401);
  }, 60_000);

  it("14. troca de empresa: sessão nova sem a elevação da anterior; o contexto antigo não envia nada", async () => {
    const account = await createAccount("troca", [["X", "SUPER_ADMIN"], ["Y", "SUPER_ADMIN"]], true);
    const tab = await signedIn(account.email);
    await tab.actions.switchTenant(tenants.X);
    await tab.identify();
    const inspection = await tab.createInspection();
    const second = await tab.createInspection();
    tab.answerWith(() => totp(account.email));
    expect(await tab.elevated(() => tab.removeInspection(inspection))).toBe("ok");
    const before = tab.sessionId()!;
    expect(await openElevations(before)).toBe(1);

    // Elevada na X: troca para Y e volta para X.
    const oldContext = tab.context();
    await tab.actions.switchTenant(tenants.Y);
    await tab.identify();
    expect(oldContext.isCurrent()).toBe(false);
    expect((await sessionRow(before)).revoked_reason).toBe("tenant_changed");
    await tab.actions.switchTenant(tenants.X);
    await tab.identify();
    expect(tab.sessionId()).not.toBe(before);
    expect(await openElevations(tab.sessionId()!)).toBe(0);
    tab.answerWith(null);
    expect(await tab.elevated(() => tab.removeInspection(second))).toBe("cancelled");
    expect(await inspectionKept(tenants.X, second.id)).toBe(true);
  }, 120_000);

  it("15a. resposta atrasada do código: outra aba entrou com outra conta antes; vale só a sessão que o servidor confirma", async () => {
    const mfaAccount = await createAccount("atraso-mfa", [["X", "SUPER_ADMIN"]], true);
    const plain = await createAccount("atraso-outra", [["X", "INSPECTOR"]], false);
    const jar = newJar();
    const first = await openTab(jar);
    await first.password(mfaAccount.email);
    const held = holdResponse(jar, "/auth/mfa/verify");
    const verifying = first.code(await totp(mfaAccount.email));
    await held.arrived;
    const second = await openTab(jar);
    await second.password(plain.email);
    held.release();
    await verifying;
    // O cookie é o da segunda aba; a primeira mostra o que o servidor confirma, nunca a sessão antiga.
    expect((await first.identify())!.account.id).toBe(plain.id);
    expect(first.challenge()).toBeNull();
  }, 60_000);

  it("15b. resposta atrasada da elevação: chega depois da troca de empresa, é descartada e não eleva a sessão nova", async () => {
    const account = await createAccount("atraso-elevacao", [["X", "SUPER_ADMIN"], ["Y", "SUPER_ADMIN"]], true);
    const jar = newJar();
    const tab = await signedIn(account.email, jar);
    await tab.actions.switchTenant(tenants.X);
    await tab.identify();
    const held = holdResponse(jar, "/session/mfa/elevation");
    const late = tab.mfa.attemptElevation(tab.actions.elevateMfa, tab.mfa.toMfaProof("totp", await totp(account.email))!);
    await held.arrived;
    const elevatedSession = tab.sessionId()!;
    await tab.actions.switchTenant(tenants.Y);
    await tab.identify();
    held.release();
    expect(await late).toEqual({ status: "session_lost" });
    expect((await sessionRow(elevatedSession)).revoked_at).not.toBeNull();
    expect(await openElevations(tab.sessionId()!)).toBe(0);
    const inspection = await tab.createInspection();
    expect(await tab.outcome(tab.removeInspection(inspection))).toBe("forbidden:403");
  }, 120_000);

  // ---------------------------------------------------------------- Chrome

  it("Chrome: senha → tela do código; código errado; TOTP certo entra; sair encerra a sessão; nada sensível fica no navegador", async () => {
    const account = await createAccount("chrome", [["X", "SUPER_ADMIN"]], true);
    const { page, errors, external, requests } = await newPage();
    await browserLogin(page, account.email);
    expect(await shows(page, "Confirme o acesso")).toBe(true);
    expect(await activeSessions(account)).toEqual({ n: 0, verified: 0 });

    const wrong = await wrongCode(account.email);
    await typeCode(page, wrong);
    expect(await shows(page, /Código inválido/)).toBe(true);
    expect(new URL(page.url()).pathname).toBe("/login");

    const right = await totp(account.email);
    await typeCode(page, right);
    await page.waitForURL((url) => url.pathname === "/dashboard", { timeout: 20_000 });
    expect(await shows(page, account.email)).toBe(true);
    expect(await activeSessions(account)).toEqual({ n: 1, verified: 1 });

    const stored = await page.evaluate(async () =>
      JSON.stringify([{ ...localStorage }, { ...sessionStorage }, (await indexedDB.databases()).map((db) => db.name), document.cookie, location.href]),
    );
    const cookies = await page.context().cookies();
    expect(cookies.find((cookie) => cookie.name === "torres_vistoria_sid")).toMatchObject({ httpOnly: true });

    await page.getByRole("button", { name: /Abrir menu da conta/ }).filter({ visible: true }).click();
    await page.getByRole("menuitem", { name: /Sair/ }).click();
    await page.waitForURL((url) => url.pathname === "/login", { timeout: 20_000 });
    expect(await activeSessions(account)).toEqual({ n: 0, verified: 0 });

    for (const secret of [wrong, right, PASSWORD, ...account.recovery]) {
      expect(stored).not.toContain(secret);
      expect(requests.join(" ")).not.toContain(secret);
    }
    // Supabase: nenhum pedido. Fontes do Google: o aplicativo as pede nos dois modos; registradas, não aprovadas.
    expect(external.filter((host) => /supabase/i.test(host))).toEqual([]);
    expect(external.filter((host) => !FONT_HOSTS.test(host))).toEqual([]);
    console.log(`[homologação] hosts externos pedidos pelo aplicativo (bloqueados no teste): ${[...new Set(external)].join(", ") || "nenhum"}`);
    expect(requests.filter((url) => /supabase/i.test(url))).toEqual([]);
    expect(errors).toEqual([]);
  }, 180_000);

  // ---------------------------------------------------------------- prazos reais (por último)

  it("7 e 12. prazos reais: desafio expirado (API e Chrome) e elevação expirada", async () => {
    const wait = async (until: number) => {
      // Progresso a cada minuto: a janela do runner mostra estas linhas (não parece travada).
      for (let left = clockStart + until - Date.now(); left > 0; left = clockStart + until - Date.now()) {
        console.log(`[homologação] aguardando prazo real: faltam ${Math.ceil(left / 1000)} s`);
        await new Promise((resolve) => setTimeout(resolve, Math.min(left, 60_000)));
      }
    };

    await wait(CHALLENGE_TTL_MS + MARGIN_MS);
    const expiring = probes.challenged!;
    expect(await expiring.code(await totp(emailOf("expira")))).toMatch(/prazo .* terminou/);
    expect(expiring.status()).toBe("unauthenticated");
    expect(await activeSessions(accounts.get(emailOf("expira"))!)).toEqual({ n: 0, verified: 0 });

    const page = probes.page!;
    await typeCode(page, await totp(emailOf("expira-chrome")));
    expect(await shows(page, /prazo da verificação em duas etapas terminou/)).toBe(true);
    expect(await page.locator("#email").filter({ visible: true }).isVisible()).toBe(true);
    expect(await activeSessions(accounts.get(emailOf("expira-chrome"))!)).toEqual({ n: 0, verified: 0 });

    await wait(ELEVATION_TTL_MS + MARGIN_MS);
    const elevated = probes.elevated!;
    expect(await openElevations(elevated.sessionId()!)).toBe(0);
    const inspection = await elevated.createInspection();
    expect(await elevated.outcome(elevated.removeInspection(inspection))).toBe("forbidden:403");
    elevated.answerWith(() => totp(emailOf("elevada")));
    expect(await elevated.elevated(() => elevated.removeInspection(inspection))).toBe("ok");
    expect(elevated.asked).toHaveLength(1);
  }, 15 * 60_000);

  it("sigilo: nenhum código, senha ou token nos logs da API", () => {
    const logs = apiLogs.join("");
    expect(logs.length).toBeGreaterThan(0);
    // Campos que só existem em requisição (corpo): nunca podem ir para o log, qualquer que seja o valor.
    expect(/"(password|recoveryCode)"\s*:/.test(logs), "campo password/recoveryCode no log").toBe(false);

    // Cobertura: cada categoria precisa ter valor REAL desta execução. Sem isso, "nada encontrado" não provaria nada.
    for (const [kind, values] of Object.entries(sensitive)) expect(values.size, `valores rastreados: ${kind}`).toBeGreaterThan(0);

    const entries = logs
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line): Record<string, unknown> => {
        try {
          return JSON.parse(line) as Record<string, unknown>;
        } catch {
          return { naoJson: line };
        }
      });

    // `code` no log é código de EVENTO (ex.: LOGIN_MFA_REQUIRED, PG_23505): começa por letra maiúscula. Código digitado é só dígitos.
    const eventCodes = entries.flatMap((entry) => (typeof entry.code === "string" ? [entry.code] : []));
    expect(eventCodes.filter((code) => !/^[A-Z][A-Z0-9_]*$/.test(code)).length, "campo code fora do formato de evento").toBe(0);
    // Os fluxos que recebem códigos passaram mesmo pelo log conferido.
    for (const event of ["MFA_LOGIN_SUCCEEDED", "MFA_ELEVATED"]) expect(eventCodes.includes(event), `evento ${event} no log`).toBe(true);

    // Só para a busca NUMÉRICA: saem o pid e a duração, números do próprio processo que poderiam coincidir com um
    // código. Texto nunca sai. Os demais valores são buscados no log bruto, sem retirar nada.
    const numericText = entries
      .map((entry) => JSON.stringify(entry, (key, value: unknown) => ((key === "pid" || key === "responseTimeMs") && typeof value === "number" ? undefined : value)))
      .join("\n");
    const runs = numericText.match(/[0-9a-z]+/gi) ?? [];
    /**
     * Código numérico no log: sozinho, ou colado a texto comum ("codigo123456"). Não conta dentro de um número maior
     * nem dentro de um identificador hexadecimal maior (UUID, hash, horário em milissegundos).
     */
    const numericLeak = (code: string) =>
      runs.some((run) => run === code || (!/^[0-9a-f]+$/i.test(run) && new RegExp(`(?<![0-9])${code}(?![0-9])`).test(run)));

    const secrets = new Set(Object.values(sensitive).flatMap((values) => [...values]));
    const haystack = logs.toLowerCase();
    const found = [...secrets].filter((secret) => (/^\d+$/.test(secret) ? numericLeak(secret) : haystack.includes(secret.toLowerCase())));
    // Só a QUANTIDADE vai para a mensagem: o valor nunca é impresso.
    expect(found.length, `${found.length} de ${secrets.size} valores sensíveis encontrados no log`).toBe(0);
  });
});
