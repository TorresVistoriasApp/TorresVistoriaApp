// @vitest-environment node
import type { BrowserContext, Page, Request } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signIn, startTorresBrowserApp, type TorresBrowserApp } from "../helpers/torres-browser-app";

/**
 * P1.7.5 — cadastro e edição do catálogo de tipos de vistoria no Chrome: aplicativo REAL (Vite em memória, `envDir`
 * vazio: nenhum .env é lido) e servidor Torres REAL (rotas, política SUPER_ADMIN, CSRF, validação e serviço) sobre
 * dados em memória. Privilégios do papel da API, RLS, índice único e corrida no PostgreSQL:
 * tests/server/inspection-type-writes-homologation.integration.test.ts. Sem PostgreSQL e sem rede externa.
 *
 * Só sob pedido, porque exige o Google Chrome instalado: TORRES_BROWSER_TESTS=1.
 */

const V1 = "/api/v1/vistoria";
const TYPES_PATH = `${V1}/inspection-types`;

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("catálogo de tipos de vistoria: cadastro e edição no Chrome", () => {
  let app: TorresBrowserApp;
  let server: TorresBrowserApp["server"];
  let origin: string;
  const adminEmail = "admin@catalogo-navegador.test";
  const inspectorEmail = "vistoriador@catalogo-navegador.test";

  beforeAll(async () => {
    app = await startTorresBrowserApp();
    ({ server, origin } = app);
    server.person(adminEmail, { X: "SUPER_ADMIN" });
    server.person(inspectorEmail, { X: "INSPECTOR" });
    server.activeType("X", "Vistoria Cautelar");
    server.activeType("Y", "Tipo da Empresa Y");
  }, 180_000);
  afterAll(() => app?.close(), 60_000);

  let context: BrowserContext;
  let page: Page;
  let problems: string[];
  let supabase: string[];
  /** Escritas no catálogo: método, corpo e se a sessão foi declarada. */
  let writes: Array<{ method: string; path: string; body: unknown; session: boolean }>;
  beforeEach(async () => {
    [problems, supabase, writes] = [[], [], []];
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
      if (!url.pathname.startsWith(TYPES_PATH) || request.method() === "GET") return;
      writes.push({ method: request.method(), path: url.pathname, body: request.postDataJSON(), session: "x-torres-session" in request.headers() });
    });
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      // Respostas de erro simuladas aparecem como "Failed to load resource": esperadas nos testes de erro.
      if (["error", "warning"].includes(message.type()) && !/Failed to load resource|hero-bg-\d+\.webp was preloaded/.test(message.text())) problems.push(message.text());
    });
  });
  afterEach(async () => {
    server.state.failing = false;
    await context.close();
    expect(supabase).toEqual([]);
    expect(problems).toEqual([]);
    // Toda escrita declara a sessão e leva só nome e/ou preço.
    for (const write of writes) {
      expect(write.session).toBe(true);
      expect(Object.keys(write.body as object).every((key) => key === "name" || key === "price")).toBe(true);
    }
  });

  const catalog = () => page.locator("section").filter({ has: page.getByRole("heading", { name: "Tipos de vistoria" }) });
  const dialog = () => page.getByRole("dialog");
  async function openSettings(email: string) {
    await page.goto(`${origin}/dashboard`);
    await signIn(page, email);
    await page.getByTestId("dashboard-heading").waitFor({ timeout: 30_000 });
    await page.goto(`${origin}/configuracoes`);
    await catalog().getByText("Vistoria Cautelar").first().waitFor({ timeout: 30_000 });
  }
  async function fill(name: string | null, priceDigits: string | null) {
    if (name !== null) await dialog().getByLabel("Nome do tipo").fill(name);
    if (priceDigits !== null) {
      const price = dialog().getByLabel("Valor de referência (R$)");
      await price.fill("");
      await price.pressSequentially(priceDigits);
    }
  }

  it("SUPER_ADMIN cadastra e edita: valor em reais, catálogo atualizado e tipo disponível na criação de vistoria", async () => {
    await openSettings(adminEmail);
    await catalog().getByRole("button", { name: "Novo tipo" }).click();
    await fill("  Vistoria de Transferência ", "18990");
    expect(await dialog().getByLabel("Valor de referência (R$)").inputValue()).toBe("R$ 189,90");
    await dialog().getByRole("button", { name: "Cadastrar tipo" }).click();
    await dialog().waitFor({ state: "detached", timeout: 15_000 });
    await catalog().getByText("Vistoria de Transferência · R$ 189,90").waitFor({ timeout: 15_000 });
    expect(writes).toEqual([{ method: "POST", path: TYPES_PATH, body: { name: "Vistoria de Transferência", price: "189.90" }, session: true }]);
    const created = server.inspectionTypes("X").find((type) => type.name === "Vistoria de Transferência")!;
    expect(created.price).toBe("189.90");

    await catalog().getByRole("button", { name: "Editar o tipo Vistoria de Transferência" }).click();
    expect(await dialog().getByLabel("Nome do tipo").inputValue()).toBe("Vistoria de Transferência");
    expect(await dialog().getByLabel("Valor de referência (R$)").inputValue()).toBe("R$ 189,90");
    await fill(null, "21000");
    await dialog().getByRole("button", { name: "Salvar alterações" }).click();
    await dialog().waitFor({ state: "detached", timeout: 15_000 });
    await catalog().getByText("Vistoria de Transferência · R$ 210,00").waitFor({ timeout: 15_000 });
    // Edição: só o que mudou.
    expect(writes.at(-1)).toEqual({ method: "PATCH", path: `${TYPES_PATH}/${created.id}`, body: { price: "210.00" }, session: true });
    expect(server.inspectionTypes("X").find((type) => type.id === created.id)).toMatchObject({ price: "210.00" });

    // O tipo novo aparece na criação de vistoria (o cache do catálogo inteiro foi recarregado); nada da empresa Y.
    await page.goto(`${origin}/vistorias/nova`);
    const select = page.getByLabel("Tipo de vistoria").filter({ visible: true }).first();
    await select.waitFor({ timeout: 30_000 });
    await page.waitForFunction(() => document.body.innerText.includes("Vistoria de Transferência") || [...document.querySelectorAll("option")].some((option) => option.textContent?.includes("Vistoria de Transferência")), undefined, { timeout: 15_000 });
    expect(await page.locator("option").allTextContents()).not.toContain("Tipo da Empresa Y");
  });

  it("validação local, nome repetido (409 no campo) e falha de comunicação (sem nova tentativa automática)", async () => {
    await openSettings(adminEmail);
    await catalog().getByRole("button", { name: "Novo tipo" }).click();
    await dialog().getByRole("button", { name: "Cadastrar tipo" }).click();
    expect(await dialog().innerText()).toContain("Informe o nome do tipo.");
    expect(await dialog().innerText()).toContain("Informe o valor de referência.");
    expect(writes).toEqual([]);

    await fill("VISTORIA CAUTELAR", "100");
    await dialog().getByRole("button", { name: "Cadastrar tipo" }).click();
    await dialog().getByText("Já existe um tipo de vistoria com este nome nesta empresa.").waitFor({ timeout: 15_000 });
    expect(writes).toHaveLength(1);

    server.state.failing = true;
    await fill("Vistoria Nova Falha", null);
    await dialog().getByRole("button", { name: "Cadastrar tipo" }).click();
    await dialog().getByText(/Não foi possível confirmar o cadastro\. Feche e confira o catálogo/).waitFor({ timeout: 15_000 });
    expect(writes).toHaveLength(2);
    expect(server.inspectionTypes("X").some((type) => type.name === "Vistoria Nova Falha")).toBe(false);
    server.state.failing = false;
    await dialog().getByRole("button", { name: "Cancelar" }).click();
    await dialog().waitFor({ state: "detached", timeout: 15_000 });
  });

  it("INSPECTOR vê o catálogo sem Novo tipo nem Editar; a API recusa a escrita direta (403)", async () => {
    await openSettings(inspectorEmail);
    expect(await catalog().getByRole("button", { name: "Novo tipo" }).count()).toBe(0);
    expect(await catalog().getByRole("button", { name: /^Editar/ }).count()).toBe(0);
    // Pedido completo (CSRF e sessão declarada): o 403 é da política de papel, não de um cabeçalho ausente.
    const answer = await page.evaluate(
      async ({ path, identity }) => {
        const session = (await (await fetch(identity, { credentials: "include" })).json()) as { session: { id: string } };
        const response = await fetch(path, {
          method: "POST",
          credentials: "include",
          headers: { "content-type": "application/json", "x-torres-request": "1", "x-torres-session": session.session.id },
          body: JSON.stringify({ name: "Do vistoriador", price: "1.00" }),
        });
        return { status: response.status, body: (await response.json()) as { error?: { code?: string } } };
      },
      { path: TYPES_PATH, identity: `${V1}/session/identity` },
    );
    expect(answer.status).toBe(403);
    expect(answer.body.error?.code).toBe("FORBIDDEN");
    expect(server.inspectionTypes("X").some((type) => type.name === "Do vistoriador")).toBe(false);
    writes = [];
  });
}, 90_000);
