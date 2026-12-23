// @vitest-environment node
import type { BrowserContext, Page, Request } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readBrowserStorage, signIn, startTorresBrowserApp, type TorresBrowserApp } from "../helpers/torres-browser-app";

/**
 * P1.7.4 — validação pública do laudo no Chrome: aplicativo REAL (Vite em memória, `envDir` vazio: nenhum .env é
 * lido), servidor Torres REAL (rota pública, política, limite, serviço e conferência do PDF) sobre dados em memória e
 * armazenamento em memória no lugar do R2. A busca pelo código no PostgreSQL (função SECURITY DEFINER, dono, grants,
 * RLS) está provada em tests/server/laudo-verification-homologation.integration.test.ts. Sem PostgreSQL, sem R2 e sem
 * rede externa.
 *
 * Só sob pedido, porque exige o Google Chrome instalado: TORRES_BROWSER_TESTS=1.
 */

const V1 = "/api/v1/vistoria";
const PUBLIC_PATH = `${V1}/public/laudos/`;

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("validação pública do laudo no Chrome", () => {
  let app: TorresBrowserApp;
  let server: TorresBrowserApp["server"];
  let origin: string;
  let laudo: { code: string; laudoNumber: string; key: string };
  let pdf: Buffer;
  const adminEmail = "admin@validacao-publica.test";

  beforeAll(async () => {
    app = await startTorresBrowserApp();
    ({ server, origin } = app);
    server.tenantName("X", "Vistorias Alfa Navegador");
    const admin = server.person(adminEmail, { X: "SUPER_ADMIN" });
    const row = server.add("X", admin, {
      status: "COMPLETED",
      client_name: "Cliente Sigiloso Navegador",
      plate: "NAV1G23",
      chassis: "9BWZZZ377VT009999",
      brand: "Fiat",
      model: "Argo",
      inspection_date: "2026-12-18",
    });
    pdf = Buffer.from("%PDF-1.7\nlaudo do navegador\n%%EOF");
    laudo = await server.issueLaudo(row, pdf);
  }, 180_000);
  afterAll(() => app?.close(), 60_000);

  let context: BrowserContext;
  let page: Page;
  let problems: string[];
  let supabase: string[];
  /** Pedidos à validação pública, com os cabeçalhos relevantes. */
  let verifications: Array<{ path: string; session: string | undefined; cookie: boolean; method: string }>;
  beforeEach(async () => {
    [problems, supabase, verifications] = [[], [], []];
    server.state.failing = false;
    context = await app.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo" });
    page = await context.newPage();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (/supabase/i.test(url.href)) supabase.push(url.pathname);
      if (url.origin !== origin) return route.abort();
      return route.continue();
    });
    page.on("request", (request: Request) => {
      const url = new URL(request.url());
      if (!url.pathname.startsWith(PUBLIC_PATH)) return;
      const headers = request.headers();
      verifications.push({ path: `${url.pathname}${url.search}`, session: headers["x-torres-session"], cookie: "cookie" in headers, method: request.method() });
    });
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      // Respostas de erro simuladas aparecem como "Failed to load resource": esperadas nos testes de erro.
      if (["error", "warning"].includes(message.type()) && !/Failed to load resource|hero-bg-\d+\.webp was preloaded/.test(message.text())) problems.push(message.text());
    });
  });
  afterEach(async () => {
    server.state.failing = false;
    const stored = await readBrowserStorage(page).catch(() => "");
    await context.close();
    expect(supabase).toEqual([]);
    expect(problems).toEqual([]);
    // Nada da validação fica guardado no aparelho (o endereço da página contém o código; os dados do laudo, não).
    for (const secret of [laudo.laudoNumber, "Vistorias Alfa Navegador", "Cliente Sigiloso Navegador", "NAV1G23"]) expect(stored).not.toContain(secret);
    // Nenhum pedido da validação declara sessão nem leva query.
    for (const request of verifications) {
      expect(request.session).toBeUndefined();
      expect(request.method).toBe("GET");
      expect(request.path).not.toContain("?");
    }
  });

  const state = (expected: string, timeout = 20_000) =>
    page.locator(`[data-testid="laudo-validation"][data-state="${expected}"]`).waitFor({ timeout });
  const main = () => page.locator("main").innerText();
  const open = async (code: string) => {
    await page.goto(`${origin}/validar/${encodeURIComponent(code)}`);
  };

  it("válido e íntegro, sem conta: identificação do laudo, nada sensível e acesso ao sistema", async () => {
    await open(laudo.code);
    await state("valid");
    const text = await main();
    for (const expected of ["LAUDO VÁLIDO", "Vistorias Alfa Navegador", laudo.laudoNumber, "18/12/2026", "Documento íntegro", "(horário de Brasília)"]) {
      expect(text).toContain(expected);
    }
    for (const secret of ["Cliente Sigiloso Navegador", "NAV1G23", "9BWZZZ377VT009999", laudo.key]) expect(text).not.toContain(secret);
    expect(await page.getByRole("link", { name: "Acessar sistema Torres Vistoria" }).getAttribute("href")).toBe("/login");
    // Em desenvolvimento o StrictMode monta a página duas vezes (a primeira busca é cancelada): 1 ou 2 pedidos, todos iguais.
    expect(verifications.length).toBeGreaterThanOrEqual(1);
    expect(verifications.length).toBeLessThanOrEqual(2);
    expect(new Set(verifications.map((request) => request.path))).toEqual(new Set([`${PUBLIC_PATH}${laudo.code}`]));
    // Página pública: nenhum pedido de sessão de negócio.
    expect(await page.locator("#email").count()).toBe(0);
  });

  it("falha de integridade: PDF guardado diferente do emitido", async () => {
    const original = server.photoStorage.objects.get(laudo.key)!;
    server.photoStorage.objects.set(laudo.key, { ...original, body: Buffer.from("%PDF-1.7\nsubstituído\n%%EOF") });
    try {
      await open(laudo.code);
      await state("tampered");
      const text = await main();
      expect(text).toContain("FALHA DE INTEGRIDADE");
      expect(text).toContain("Documento adulterado ou substituído");
      expect(text).not.toContain("LAUDO VÁLIDO");
    } finally {
      server.photoStorage.objects.set(laudo.key, original);
    }
  });

  it("arquivo indisponível: laudo registrado; 'Conferir novamente' volta a conferir e mostra o válido", async () => {
    const original = server.photoStorage.objects.get(laudo.key)!;
    server.photoStorage.objects.delete(laudo.key);
    await open(laudo.code);
    await state("unverifiable");
    expect(await main()).toContain("Arquivo indisponível para verificação");
    server.photoStorage.objects.set(laudo.key, original);
    const before = verifications.length;
    await page.getByRole("button", { name: "Conferir novamente" }).click();
    await state("valid");
    expect(verifications.length).toBe(before + 1);
  });

  it("não encontrado: código inexistente consulta o servidor; código fora do formato nem sai do navegador; mesma tela", async () => {
    await open("TV-AAAA-BBBB-CCCC");
    await state("not_found");
    expect(await main()).toContain("LAUDO NÃO ENCONTRADO");
    const afterServerLookup = verifications.length;
    expect(afterServerLookup).toBeGreaterThanOrEqual(1);
    await open("codigo-qualquer");
    await state("not_found");
    expect(await main()).toContain("Código informado: codigo-qualquer");
    expect(verifications.length).toBe(afterServerLookup);
  });

  it("erro de comunicação: mensagem e 'Tentar novamente'; nunca 'não encontrado'", async () => {
    server.state.failing = true;
    await open(laudo.code);
    await state("error");
    const text = await main();
    expect(text).toContain("Não foi possível validar o laudo agora.");
    expect(text).not.toContain("LAUDO NÃO ENCONTRADO");
    server.state.failing = false;
    await page.getByRole("button", { name: "Tentar novamente" }).click();
    await state("valid");
  });

  it("limite de consultas (429): mostra o tempo de espera do servidor", async () => {
    await context.route(`**${PUBLIC_PATH}**`, (route) =>
      route.fulfill({
        status: 429,
        headers: { "content-type": "application/json", "retry-after": "42", "cache-control": "private, no-store" },
        body: JSON.stringify({ error: { code: "RATE_LIMITED", message: "Muitas requisições.", requestId: "r", details: { retryAfterSeconds: 42 } } }),
      }),
    );
    await open(laudo.code);
    await state("error");
    expect(await main()).toContain("Aguarde 42 s e tente novamente.");
  });

  it("com conta conectada: a validação funciona sem declarar a sessão e a sessão continua ativa", async () => {
    await page.goto(`${origin}/dashboard`);
    await signIn(page, adminEmail);
    await page.getByTestId("dashboard-heading").waitFor({ timeout: 30_000 });
    await open(laudo.code);
    await state("valid");
    expect(verifications.at(-1)!.session).toBeUndefined();
    await page.goto(`${origin}/dashboard`);
    await page.getByTestId("dashboard-heading").waitFor({ timeout: 30_000 });
  });
});
