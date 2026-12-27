// @vitest-environment node
import type { BrowserContext, Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Secret } from "../../server/src/config/secret";
import { encodeBase32 } from "../../server/src/modules/auth/mfa/base32";
import type { BootstrapEnrollmentService } from "../../server/src/modules/auth/mfa/mfa-bootstrap-enrollment-service";
import { generateRecoveryCodes } from "../../server/src/modules/auth/mfa/recovery-codes";
import { buildOtpauthUri, generateTotpSecret, totpAt } from "../../server/src/modules/auth/mfa/totp";
import { generateSessionToken } from "../../server/src/modules/auth/session/session-token";
import { decodeQrCode } from "../helpers/decode-qr-code";
import { readBrowserStorage, startTorresBrowserApp, type TorresBrowserApp } from "../helpers/torres-browser-app";

/**
 * Primeiro acesso administrativo no Chrome: aplicativo REAL (Vite em memória, nenhum .env lido) e rotas REAIS do
 * servidor, com o serviço em memória. Sem PostgreSQL e sem rede externa. Só com TORRES_BROWSER_TESTS=1.
 */

const EMAIL = "admin@primeiro-acesso.test";
const PASSWORD = "senha secreta do navegador";
const BOOTSTRAP = generateSessionToken().reveal();

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("primeiro acesso administrativo no Chrome", () => {
  let app: TorresBrowserApp;
  let ttlMs = 5 * 60_000;
  let secret: Buffer;
  let token: string;
  const issued = new Set<string>([PASSWORD, BOOTSTRAP]);
  const service: BootstrapEnrollmentService = {
    start: async ({ email, password, bootstrapCode }) => {
      if (email !== EMAIL || password !== PASSWORD || bootstrapCode !== BOOTSTRAP) return { ok: false, kind: "invalid", reason: "code_not_found" };
      secret = generateTotpSecret();
      token = generateSessionToken().reveal();
      const key = encodeBase32(secret, { padding: false });
      issued.add(key).add(token);
      return {
        ok: true,
        challenge: { token: new Secret(token), expiresAt: new Date(Date.now() + ttlMs) },
        otpauthUri: new Secret(buildOtpauthUri({ issuer: "Torres Vistoria", accountName: EMAIL, secret })),
        manualEntryKey: new Secret(key),
      };
    },
    confirm: async (input) => {
      if (input.token !== token || input.code !== totpAt(secret, Date.now())) return { ok: false, kind: "invalid", reason: "invalid_code", challengeEnded: false };
      const codes = generateRecoveryCodes();
      for (const code of codes) issued.add(code);
      return { ok: true, recoveryCodes: new Secret<readonly string[]>(codes), sessionsRevoked: 0 };
    },
  };

  beforeAll(async () => {
    app = await startTorresBrowserApp({ bootstrapEnrollment: service });
  }, 180_000);
  afterAll(() => app?.close(), 60_000);

  let context: BrowserContext;
  let page: Page;
  let problems: string[];
  let external: string[];
  let urls: string[];
  beforeEach(async () => {
    [problems, external, urls] = [[], [], []];
    ttlMs = 5 * 60_000;
    context = await app.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "pt-BR" });
    page = await context.newPage();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      urls.push(url.href);
      if (url.origin === app.origin) return route.continue();
      external.push(url.href);
      return route.abort();
    });
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      if (["error", "warning"].includes(message.type()) && !/Failed to load resource|hero-bg-\d+\.webp was preloaded/.test(message.text())) problems.push(message.text());
    });
  });
  afterEach(async () => {
    const stored = await readBrowserStorage(page);
    const cookies = await context.cookies();
    await context.close();
    expect(problems).toEqual([]);
    // Nenhum segredo no aparelho, no histórico, no endereço ou em qualquer URL pedida; nada foi para fora com ele.
    for (const value of issued) expect([stored, ...urls, ...external].join("\n")).not.toContain(value);
    expect(external.filter((url) => /qr|chart|otpauth/i.test(url))).toEqual([]);
    expect(cookies.map((cookie) => cookie.name)).not.toContain("torres_vistoria_sid");
  });

  const step = (name: string) => page.locator(`[data-testid="first-access"][data-step="${name}"]`).waitFor({ timeout: 20_000 });
  const submitCredentials = async (code = BOOTSTRAP) => {
    await page.getByLabel("E-mail").fill(EMAIL);
    await page.getByLabel("Senha", { exact: true }).fill(PASSWORD);
    await page.getByLabel("Código de autorização").fill(code);
    await page.getByRole("button", { name: "Continuar" }).click();
  };
  const open = async () => {
    await page.goto(`${app.origin}/primeiro-acesso`);
    await step("credentials");
    const consent = page.getByRole("button", { name: /aceitar|entendi|recusar/i }).first();
    if (await consent.isVisible().catch(() => false)) await consent.click();
  };
  /** Matriz lida do SVG na tela. */
  const shownQr = async () => {
    const svg = page.getByRole("img", { name: /QR Code/ });
    const size = Number((await svg.getAttribute("viewBox"))!.split(" ")[2]) - 8;
    const dark = new Set([...(await svg.locator("path").getAttribute("d"))!.matchAll(/M(\d+),(\d+)h1/g)].map(([, x, y]) => `${Number(x) - 4},${Number(y) - 4}`));
    return decodeQrCode(Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) => dark.has(`${x},${y}`)))).text;
  };

  it("do login até os códigos: recusa genérica, QR local, código errado, foco, redimensionamento, confirmação explícita e volta ao login", async () => {
    await page.goto(`${app.origin}/login`);
    await page.getByRole("link", { name: "Fazer o primeiro acesso" }).filter({ visible: true }).click();
    await open();
    await submitCredentials(generateSessionToken().reveal());
    expect(await page.getByRole("alert").first().innerText()).toContain("Não foi possível iniciar o primeiro acesso com os dados informados");
    await submitCredentials();
    await step("enroll");
    expect(await page.evaluate(() => document.activeElement?.getAttribute("data-testid"))).toBe("first-access");
    const uri = await shownQr();
    expect(uri).toBe(buildOtpauthUri({ issuer: "Torres Vistoria", accountName: EMAIL, secret }));
    expect((await page.locator("code").innerText()).replaceAll(" ", "")).toBe(encodeBase32(secret, { padding: false }));

    const valid = totpAt(secret, Date.now());
    await page.getByLabel("Código do autenticador").fill(valid === "000000" ? "111111" : "000000");
    await page.getByRole("button", { name: "Confirmar e ativar" }).click();
    await page.getByRole("alert").filter({ hasText: "Código inválido" }).waitFor();
    // O campo foi limpo e a tela sobrevive à mudança de tamanho e à volta do foco.
    expect(await page.getByLabel("Código do autenticador").inputValue()).toBe("");
    await page.setViewportSize({ width: 375, height: 740 });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    expect(await shownQr()).toBe(uri);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    await page.getByLabel("Código do autenticador").fill(totpAt(secret, Date.now()));
    await page.getByRole("button", { name: "Confirmar e ativar" }).click();
    await step("codes");
    expect(await page.getByRole("list", { name: "Códigos de recuperação" }).getByRole("listitem").count()).toBe(10);
    expect(await page.locator("body").innerText()).not.toContain(encodeBase32(secret, { padding: false }));

    const finish = page.getByRole("button", { name: "Concluir e ir para o login" });
    expect(await finish.isDisabled()).toBe(true);
    // Sair sem guardar pergunta antes.
    await page.getByRole("link", { name: /voltar ao login/i }).click();
    await page.getByRole("button", { name: "Continuar aqui" }).click();
    await page.getByRole("checkbox", { name: /Guardei os códigos/ }).check();
    await finish.click();
    await page.waitForURL(`${app.origin}/login`);
    await page.goBack().catch(() => undefined);
    expect(await page.getByRole("list", { name: "Códigos de recuperação" }).count()).toBe(0);
  }, 90_000);

  it("prazo vencido: o segredo some da tela e dá para recomeçar", async () => {
    ttlMs = 3_000;
    await open();
    await submitCredentials();
    await step("enroll");
    await step("ended");
    expect(await page.getByRole("heading", { name: "O prazo do cadastro terminou" }).count()).toBe(1);
    expect(await page.getByRole("img", { name: /QR Code/ }).count()).toBe(0);
    await page.getByRole("button", { name: "Recomeçar" }).click();
    await step("credentials");
    expect(await page.getByLabel("Senha", { exact: true }).inputValue()).toBe("");
  }, 60_000);
});
