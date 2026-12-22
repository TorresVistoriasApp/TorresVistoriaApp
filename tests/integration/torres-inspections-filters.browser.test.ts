// @vitest-environment node
import type { Browser, BrowserContext, Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readBrowserStorage, signIn, startTorresBrowserApp, type TorresBrowserApp } from "../helpers/torres-browser-app";

/**
 * P1.6.6 — filtros avançados da listagem de vistorias no Chrome: aplicativo REAL (Vite em memória, `envDir` vazio:
 * nenhum .env é lido) e servidor Torres REAL sobre dados em memória. Sem PostgreSQL e sem rede externa.
 *
 * Só sob pedido, porque exige o Google Chrome instalado: TORRES_BROWSER_TESTS=1.
 */

const LIST = "/api/v1/vistoria/inspections";
const pad = (value: number) => String(value).padStart(2, "0");

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("filtros da listagem no Chrome", () => {
  let app: TorresBrowserApp;
  let server: TorresBrowserApp["server"];
  let browser: Browser;
  let origin: string;
  let accounts = 0;

  beforeAll(async () => {
    app = await startTorresBrowserApp();
    ({ server, browser, origin } = app);
  }, 180_000);
  afterAll(() => app?.close(), 60_000);

  let context: BrowserContext;
  let page: Page;
  let problems: string[];
  let supabase: string[];
  /** Consultas da listagem (só o `?…`), na ordem. */
  let lists: string[];
  beforeEach(async () => {
    [problems, supabase, lists] = [[], [], []];
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo" });
    page = await context.newPage();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (/supabase/i.test(url.href)) supabase.push(url.pathname);
      if (url.origin !== origin) return route.abort();
      if (url.pathname === LIST && route.request().method() === "GET") lists.push(url.search);
      return route.continue();
    });
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      if (["error", "warning"].includes(message.type()) && !/Failed to load resource|hero-bg-\d+\.webp was preloaded/.test(message.text())) problems.push(message.text());
    });
  });
  afterEach(async () => {
    const stored = await readBrowserStorage(page);
    await context.close();
    // Nada dos filtros fica no aparelho nem no endereço.
    expect(stored).not.toMatch(/fiat|2026-01-0|dateFrom|[?&]q=/i);
    expect(supabase).toEqual([]);
    expect(problems).toEqual([]);
    for (const search of lists) expect(search).not.toMatch(/tenant|account|responsible/i);
  });

  const shows = (text: string | RegExp, timeout = 15_000) =>
    page.getByText(text).filter({ visible: true }).first().waitFor({ timeout }).then(
      () => true,
      () => false,
    );
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
  const field = (label: string) => page.getByLabel(label, { exact: true });
  const search = () => button("Buscar").click();
  const firstCard = () => page.locator('main ul[aria-label="Vistorias"] a').first().innerText();
  const showing = (text: string) => shows(`Mostrando ${text}`);
  const back = () => page.getByRole("link", { name: "Voltar para Vistorias" });
  const firstCardIs = (title: string) =>
    page.waitForFunction((expected) => document.querySelector('main ul[aria-label="Vistorias"] a')?.textContent === expected, title, { timeout: 15_000 });

  /**
   * Empresa X: 26 Fiat (nº 1–26; datas de 26/01 a 01/01, a mais antiga é a mais nova; os pares do tipo Cautelar),
   * um Gol sem data (nº 27) e um Honda de outro tipo (nº 28). Empresa Y: um Fiat só dela.
   */
  async function open(roles: Parameters<typeof server.person>[1] = { X: "INSPECTOR" }) {
    const email = `filtros${++accounts}@x.test`;
    const id = server.person(email, roles);
    const cautelar = server.activeType("X", `Cautelar ${accounts}`);
    const transfer = server.activeType("X", `Transferência ${accounts}`);
    // O servidor é o mesmo em todos os testes: a numeração continua; cada conta (INSPECTOR) só vê as suas.
    const base = server.add("X", id, { status: "ARCHIVED", client_name: "Arquivada" }).number;
    for (let i = 1; i <= 26; i += 1) {
      server.add("X", id, { client_name: `Cliente ${i}`, brand: "Fiat", model: "Uno", plate: `FIA${1000 + i}`, inspection_date: `2026-01-${pad(27 - i)}`, inspection_type_id: i % 2 ? null : cautelar });
    }
    server.add("X", id, { client_name: "Bruno Sem Data", brand: "Volkswagen", model: "Gol", plate: "GOL0001" });
    server.add("X", id, { client_name: "Carla", brand: "Honda", model: "Fit", plate: "HON0001", inspection_date: "2026-03-10", inspection_type_id: transfer });
    server.add("Y", id, { client_name: "Cliente da Y", brand: "Fiat", model: "Palio" });
    await page.goto(`${origin}/vistorias`);
    await signIn(page, email);
    await page.getByTestId("vistorias-heading").waitFor({ timeout: 30_000 });
    expect(await showing("1–25 de 28")).toBe(true);
    return { email, cautelar: `Cautelar ${accounts}`, nº: (n: number) => `Vistoria nº ${base + n}` };
  }

  it("pesquisa, paginação, tipo, período (com validação e aviso), ordenação, ida ao detalhe e volta, e limpeza", async () => {
    const { cautelar, nº } = await open();

    await field("Pesquisa geral").fill("  fiat ");
    await search();
    expect(await showing("1–25 de 26")).toBe(true);
    await button("Próxima").click();
    expect(await showing("26–26 de 26")).toBe(true);

    // Detalhe e volta: a página e a pesquisa continuam.
    await page.getByRole("link", { name: nº(1), exact: true }).click();
    await back().waitFor({ timeout: 15_000 });
    await back().click();
    expect(await showing("26–26 de 26")).toBe(true);
    expect(await field("Pesquisa geral").inputValue()).toBe("  fiat ");

    // Filtro novo: primeira página.
    await field("Tipo de vistoria").selectOption({ label: cautelar });
    await search();
    expect(await showing("1–13 de 13")).toBe(true);

    // Período incompleto ou invertido: nenhuma requisição, mensagem e foco no período.
    const sent = lists.length;
    await field("Data inicial").fill("2026-01-10");
    await search();
    expect(await shows("Informe a data inicial e a data final do período.")).toBe(true);
    expect(await field("Data inicial").evaluate((element) => element === document.activeElement)).toBe(true);
    expect(await field("Data inicial").getAttribute("aria-invalid")).toBe("true");
    await field("Data final").fill("2026-01-01");
    await search();
    expect(await shows("A data inicial não pode ser posterior à data final.")).toBe(true);
    expect(lists).toHaveLength(sent);
    expect(await shows("vistorias sem data", 500)).toBe(false);

    await field("Data inicial").fill("2026-01-01");
    await field("Data final").fill("2026-01-10");
    await search();
    expect(await showing("1–5 de 5")).toBe(true);
    expect(await shows("Com o período aplicado, vistorias sem data da vistoria não aparecem na lista.")).toBe(true);
    expect(await page.getByRole("alert").filter({ visible: true }).count()).toBe(0);
    expect(await firstCard()).toBe(nº(26));

    await field("Ordenar por").selectOption({ label: "Data da vistoria (mais recente primeiro)" });
    await firstCardIs(nº(18));
    expect(await showing("1–5 de 5")).toBe(true);
    expect(lists.at(-1)).toMatch(/^\?limit=25&offset=0&sort=inspectionDate&inspectionTypeId=[0-9a-f-]{36}&dateFrom=2026-01-01&dateTo=2026-01-10&q=fiat$/);

    // Volta do detalhe com tudo aplicado: formulário, ordem, aviso e resultado iguais.
    await page.getByRole("link", { name: nº(18), exact: true }).click();
    await back().waitFor({ timeout: 15_000 });
    await page.goBack();
    expect(await showing("1–5 de 5")).toBe(true);
    expect(await firstCard()).toBe(nº(18));
    expect(await field("Data inicial").inputValue()).toBe("2026-01-01");
    expect(await field("Data final").inputValue()).toBe("2026-01-10");
    expect(await field("Tipo de vistoria").locator("option:checked").innerText()).toBe(cautelar);
    expect(await field("Ordenar por").inputValue()).toBe("inspectionDate");
    expect(await shows("Com o período aplicado")).toBe(true);
    expect(new URL(page.url()).search).toBe("");

    // Status e placa continuam funcionando junto com os novos.
    await field("Começo da placa").fill("fia-102");
    await search();
    expect(await showing("1–4 de 4")).toBe(true);
    await button("Arquivada").click();
    expect(await shows("Nenhuma vistoria encontrada")).toBe(true);
    expect(lists.at(-1)).toContain("status=ARCHIVED&plate=FIA102");

    // Limpar: todos os filtros saem, a ordenação escolhida fica.
    await button("Limpar filtros").click();
    expect(await showing("1–25 de 28")).toBe(true);
    for (const label of ["Pesquisa geral", "Começo da placa", "Nome do cliente", "Data inicial", "Data final", "Tipo de vistoria"]) expect(await field(label).inputValue(), label).toBe("");
    expect(await shows("Com o período aplicado", 500)).toBe(false);
    expect(await field("Ordenar por").inputValue()).toBe("inspectionDate");
    expect(await firstCard()).toBe(nº(28));
    expect(lists.at(-1)).toBe("?limit=25&offset=0&sort=inspectionDate");
  });

  it("pesquisa por placa com separadores e por número; curta demais não chega ao servidor", async () => {
    const { nº } = await open();
    await field("Pesquisa geral").fill("gol-0001");
    await search();
    expect(await showing("1–1 de 1")).toBe(true);
    expect(await firstCard()).toBe(nº(27));
    await field("Pesquisa geral").fill(nº(28).replace(/\D/g, ""));
    await search();
    await firstCardIs(nº(28));
    const sent = lists.length;
    await field("Pesquisa geral").fill("a");
    await search();
    expect(await shows("Digite de 2 a 100 caracteres.")).toBe(true);
    expect(lists).toHaveLength(sent);
  });

  it("troca de empresa e saída: os filtros da anterior não aparecem nem são reenviados", async () => {
    const { email } = await open({ X: "INSPECTOR", Y: "INSPECTOR" });
    await field("Pesquisa geral").fill("fiat");
    await field("Data inicial").fill("2026-01-01");
    await field("Data final").fill("2026-01-31");
    await search();
    expect(await showing("1–25 de 26")).toBe(true);

    await page.getByRole("link", { name: /Trocar de empresa/ }).first().click();
    await page.locator("main ul button:enabled").first().click();
    await page.getByRole("link", { name: /Trocar de empresa/ }).first().waitFor({ timeout: 30_000 });
    await page.locator('a[href="/vistorias"]').filter({ visible: true }).first().click();
    expect(await showing("1–1 de 1")).toBe(true);
    expect(await shows("Cliente da Y")).toBe(true);
    expect(await field("Pesquisa geral").inputValue()).toBe("");
    expect(await field("Data inicial").inputValue()).toBe("");
    expect(await shows("Com o período aplicado", 500)).toBe(false);
    expect(lists.at(-1)).toBe("?limit=25&offset=0");

    // De volta à primeira: também começa do zero (a árvore da empresa remontou).
    await page.getByRole("link", { name: /Trocar de empresa/ }).first().click();
    await page.locator("main ul button:enabled").first().click();
    await page.getByRole("link", { name: /Trocar de empresa/ }).first().waitFor({ timeout: 30_000 });
    await page.locator('a[href="/vistorias"]').filter({ visible: true }).first().click();
    expect(await showing("1–25 de 28")).toBe(true);
    expect(await field("Pesquisa geral").inputValue()).toBe("");

    // Saída e nova entrada: nada da pesquisa anterior.
    await field("Pesquisa geral").fill("honda");
    await search();
    expect(await showing("1–1 de 1")).toBe(true);
    await button("Abrir menu da conta").filter({ visible: true }).first().click();
    await page.getByRole("menuitem", { name: /Sair/ }).click();
    await page.goto(`${origin}/vistorias`);
    await signIn(page, email);
    await page.getByTestId("vistorias-heading").waitFor({ timeout: 30_000 });
    expect(await showing("1–25 de 28")).toBe(true);
    expect(await field("Pesquisa geral").inputValue()).toBe("");
    expect(lists.at(-1)).toBe("?limit=25&offset=0");
  });

  it("360 px: filtros sem rolagem horizontal, e funcionam pelo celular", async () => {
    await page.setViewportSize({ width: 360, height: 740 });
    await open();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await field("Pesquisa geral").fill("honda");
    await field("Ordenar por").selectOption("number");
    await search();
    expect(await showing("1–1 de 1")).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}, 120_000);
