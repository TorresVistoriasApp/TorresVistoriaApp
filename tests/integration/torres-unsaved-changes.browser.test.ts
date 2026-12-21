// @vitest-environment node
import type { BrowserContext, Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readBrowserStorage, signIn, startTorresBrowserApp, type TorresBrowserApp } from "../helpers/torres-browser-app";

/**
 * P1.6.4.6 — proteção contra perda de alterações, consolidada, no Chrome com o aplicativo e o servidor Torres REAIS
 * sobre dados em memória. Completa as suítes da criação, da edição e do conflito (que cobrem cancelar, voltar, trocar
 * de empresa, recarregar, "Sair", salvar, rearmar e a resolução do 409) com: navegação pelo menu, fechar a aba,
 * salvamento em andamento, falha, e o fim da sessão sem pedido da pessoa. Só sob pedido: TORRES_BROWSER_TESTS=1.
 */

const V1 = "/api/v1/vistoria";
const PERSONAL = /Ana Sigilosa|Bia Reservada|123\.?456\.?789|ana@sigilo|ABC1D23/i;
const FULL = { client_name: "Ana Sigilosa", client_document: "12345678909", client_email: "ana@sigilo.test", plate: "ABC1D23", color: "Prata" };
const LOSS = "A sessão terminou ou mudou antes de as alterações da tela aberta serem salvas.";

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("alterações não salvas no Chrome", () => {
  let app: TorresBrowserApp;
  let accounts = 0;
  beforeAll(async () => {
    app = await startTorresBrowserApp();
  }, 180_000);
  afterAll(() => app?.close(), 60_000);

  let context: BrowserContext;
  let page: Page;
  let problems: string[];
  let supabase: string[];
  let writes: string[];
  /** O que fazer com as escritas de vistoria. Número: responde esse status. */
  let onWrite: "continue" | number | Promise<void>;
  beforeEach(async () => {
    [problems, supabase, writes, onWrite] = [[], [], [], "continue"];
    app.server.state.failing = false;
    context = await app.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo" });
    page = await context.newPage();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      if (/supabase/i.test(url.href)) supabase.push(url.pathname);
      if (url.origin !== app.origin) return route.abort();
      if (url.pathname.startsWith(`${V1}/inspections`) && (method === "POST" || method === "PATCH")) {
        writes.push(method);
        if (typeof onWrite === "number") return route.fulfill({ status: onWrite, json: { error: { code: "X", message: "técnico", requestId: null } } });
        if (onWrite !== "continue") {
          const response = await route.fetch();
          await onWrite;
          return route.fulfill({ response }).catch(() => undefined);
        }
      }
      return route.continue();
    });
    context.on("page", (other) => {
      other.on("pageerror", (error) => problems.push(error.message));
    });
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      if (["error", "warning"].includes(message.type()) && !/Failed to load resource|hero-bg-\d+\.webp was preloaded/.test(message.text())) problems.push(message.text());
      if (PERSONAL.test(message.text())) problems.push("dado pessoal no console");
    });
  });
  afterEach(async () => {
    const stored = page.isClosed() ? "" : await readBrowserStorage(page);
    await context.close();
    expect(stored).not.toMatch(PERSONAL);
    expect(app.server.logs.join("")).not.toMatch(PERSONAL);
    expect(supabase).toEqual([]);
    expect(problems).toEqual([]);
  });

  const shows = (text: string | RegExp, timeout = 15_000) =>
    page.getByText(text).filter({ visible: true }).first().waitFor({ timeout }).then(
      () => true,
      () => false,
    );
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
  const link = (name: string | RegExp) => page.getByRole("link", { name }).filter({ visible: true }).first();
  const at = () => new URL(page.url()).pathname;
  const field = (label: string) => page.getByLabel(label, { exact: true });
  const question = () => page.getByRole("dialog").getByText(/^Descartar (o que foi preenchido|as alterações)\?$/);
  /** Responde "ficar" e espera o diálogo fechar (até lá, ele disputa o foco). */
  const stay = async (label: "Continuar preenchendo" | "Continuar editando") => {
    await question().waitFor({ timeout: 10_000 });
    await button(label).click();
    await question().waitFor({ state: "hidden" });
  };
  const nativeWarning = async (action: () => Promise<unknown>) => {
    const dialog = page.waitForEvent("dialog");
    void action().catch(() => undefined);
    const warning = await dialog;
    const type = warning.type();
    await warning.dismiss();
    return type;
  };
  async function account(roles: Parameters<TorresBrowserApp["server"]["person"]>[1] = { X: "INSPECTOR" }) {
    const email = `conta${++accounts}@x.test`;
    return { email, id: app.server.person(email, roles) };
  }
  async function openCreate() {
    const { email } = await account();
    await page.goto(`${app.origin}/vistorias/nova`);
    await signIn(page, email);
    await page.getByTestId("nova-vistoria-heading").waitFor({ timeout: 30_000 });
  }
  async function openEdit(roles?: Parameters<TorresBrowserApp["server"]["person"]>[1]) {
    const { email, id } = await account(roles);
    const row = app.server.add("X", id, FULL);
    await page.goto(`${app.origin}/vistorias/${row.id}/editar`);
    await signIn(page, email);
    await button("Salvar alterações").waitFor({ timeout: 30_000 });
    return row;
  }

  it("criação: menu, fechar a aba e confirmar; a saída confirmada não é tratada como perda", async () => {
    await openCreate();
    // Vazio: nada a perguntar.
    await link(/^Vistorias$/).click();
    expect(await shows("Vistorias sob sua responsabilidade.")).toBe(true);
    await page.getByRole("main").getByRole("link", { name: "Nova vistoria" }).click();
    await field("Nome").fill("Ana Sigilosa");

    await link(/^Dashboard$/).click();
    await stay("Continuar preenchendo");
    expect(at()).toBe("/vistorias/nova");
    expect(await nativeWarning(() => page.close({ runBeforeUnload: true }))).toBe("beforeunload");
    expect(page.isClosed()).toBe(false);
    expect(await field("Nome").inputValue()).toBe("Ana Sigilosa");

    await link(/^Dashboard$/).click();
    await question().waitFor();
    await button("Descartar").click();
    await page.waitForURL(/\/dashboard$/);
    expect(await page.locator("body").innerText()).not.toMatch(PERSONAL);
    expect(await shows(LOSS, 1_000)).toBe(false);
    expect(writes).toEqual([]);
  });

  it("edição: falha e envio em andamento mantêm a proteção; salvar desarma; desfazer à mão também", async () => {
    const row = await openEdit();
    await field("Cor").fill("Azul");
    await field("Cor").fill("Prata");
    // De volta ao valor salvo: nada a perder.
    await link("Voltar para a vistoria").click();
    expect(await shows("Somente para consulta.")).toBe(true);
    await link("Editar vistoria").click();

    await field("Cor").fill("Azul");
    onWrite = 500;
    await button("Salvar alterações").click();
    expect(await shows("O servidor não confirmou a operação.")).toBe(true);
    await link("Cancelar").click();
    await stay("Continuar editando");
    expect(await field("Cor").inputValue()).toBe("Azul");

    let release!: () => void;
    onWrite = new Promise((resolve) => (release = resolve));
    await button("Salvar alterações").click();
    await button("Salvando…").waitFor();
    expect(await nativeWarning(() => page.reload())).toBe("beforeunload");
    await link("Cancelar").click();
    expect(await shows("As alterações estão sendo salvas. Se você sair agora")).toBe(true);
    await button("Continuar editando").click();
    release();
    expect(await shows("Somente para consulta.")).toBe(true);
    expect(at()).toBe(`/vistorias/${row.id}`);
    expect(row).toMatchObject({ color: "Azul", row_version: 2 });
    // Desarmada: sair não pergunta e não há aviso de perda.
    await link("Voltar para Vistorias").click();
    expect(await shows("Vistorias sob sua responsabilidade.")).toBe(true);
    expect(await shows(LOSS, 1_000)).toBe(false);
  });

  it("logout confirmado: a tela de login não mostra dados nem aviso de perda", async () => {
    await openEdit();
    await field("Nome").fill("Bia Reservada");
    await button("Abrir menu da conta").filter({ visible: true }).first().click();
    await page.getByRole("menuitem", { name: /Sair/ }).click();
    await question().waitFor();
    await button("Descartar").click();
    await page.locator("#email").filter({ visible: true }).waitFor({ timeout: 15_000 });
    expect(await page.locator("body").innerText()).not.toMatch(PERSONAL);
    expect(await shows(LOSS, 1_000)).toBe(false);
  });

  it("sessão encerrada pelo servidor: avisa antes de verificar e, depois, que o não salvo foi descartado", async () => {
    await openCreate();
    await field("Nome").fill("Ana Sigilosa");
    await field("Placa").fill("ABC1D23");
    await context.clearCookies();
    await button("Criar vistoria").click();
    expect(await shows("Sua sessão terminou ou mudou em outra aba.")).toBe(true);
    expect(await shows("Se a sessão tiver terminado, o que está nesta tela será descartado ao verificar.")).toBe(true);
    expect(await field("Nome").inputValue()).toBe("Ana Sigilosa");
    await button("Verificar minha sessão").click();
    await page.locator("#email").filter({ visible: true }).waitFor({ timeout: 15_000 });
    expect(await shows(LOSS)).toBe(true);
    expect(await page.locator("body").innerText()).not.toMatch(PERSONAL);
    await button("Entendi").click();
    expect(await shows(LOSS, 1_000)).toBe(false);
  });

  it("outra conta entra em outra aba: a edição some, o aviso aparece e nada da conta anterior fica na tela", async () => {
    const row = await openEdit();
    await field("Nome").fill("Bia Reservada");
    // Outra aba do mesmo navegador entra com outra conta: o cookie da sessão passa a ser o dela.
    const other = await account();
    const login = await context.request.post(`${app.origin}${V1}/auth/login`, {
      headers: { origin: app.origin, "x-torres-request": "1", "content-type": "application/json" },
      data: { email: other.email, password: "frase simples" },
    });
    expect(login.ok()).toBe(true);
    await button("Salvar alterações").click();
    expect(await shows(LOSS, 30_000)).toBe(true);
    await page.waitForTimeout(500);
    expect(await page.locator("body").innerText()).not.toMatch(PERSONAL);
    expect(await page.locator("form").count()).toBe(0);
    expect(row).toMatchObject({ client_name: "Ana Sigilosa", row_version: 1 });
  });

  it("troca de empresa confirmada: a empresa seguinte não vê dados nem aviso de perda", async () => {
    await openEdit({ X: "INSPECTOR", Y: "INSPECTOR" });
    await field("Nome").fill("Bia Reservada");
    await link(/Trocar de empresa/).click();
    await question().waitFor();
    await button("Descartar").click();
    await page.locator("main ul button:enabled").first().click();
    await link(/Trocar de empresa/).waitFor();
    await page.waitForTimeout(500);
    expect(await page.locator("body").innerText()).not.toMatch(PERSONAL);
    expect(await shows(LOSS, 1_000)).toBe(false);
    expect(writes).toEqual([]);
  });
}, 90_000);
