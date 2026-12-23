// @vitest-environment node
import type { Browser, BrowserContext, Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readBrowserStorage, signIn, startTorresBrowserApp, type TorresBrowserApp } from "../helpers/torres-browser-app";

/**
 * P1.7.2 — Dashboard do modo Torres no Chrome: aplicativo REAL (Vite em memória, `envDir` vazio: nenhum .env é lido)
 * e servidor Torres REAL (rotas, política, escopo e serviço do Dashboard da P1.7.1) sobre dados em memória. O banco em
 * memória reproduz a semântica do SQL do Dashboard, provada no PostgreSQL em tests/server/dashboard-homologation.
 * Sem PostgreSQL e sem rede externa.
 *
 * Só sob pedido, porque exige o Google Chrome instalado: TORRES_BROWSER_TESTS=1.
 */

const V1 = "/api/v1/vistoria";
const DASHBOARD_PATHS = [`${V1}/dashboard/summary`, `${V1}/dashboard/monthly`, `${V1}/dashboard/brands`];
const YEAR = new Date().getFullYear();
const day = (month: number, date = 10) => `${YEAR}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`;

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("Dashboard no Chrome", () => {
  let app: TorresBrowserApp;
  let server: TorresBrowserApp["server"];
  let browser: Browser;
  let origin: string;
  let accounts = 0;

  let data: ReturnType<typeof seed>;
  beforeAll(async () => {
    app = await startTorresBrowserApp();
    ({ server, browser, origin } = app);
    data = seed();
  }, 180_000);
  afterAll(() => app?.close(), 60_000);

  let context: BrowserContext;
  let page: Page;
  let problems: string[];
  let supabase: string[];
  /** Pedidos à API Torres (caminho + query), na ordem. */
  let requests: string[];
  /** Textos que nunca podem ficar guardados no aparelho. */
  let secrets: string[];
  beforeEach(async () => {
    [problems, supabase, requests, secrets] = [[], [], [], []];
    server.state.failing = false;
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo" });
    page = await context.newPage();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (/supabase/i.test(url.href)) supabase.push(url.pathname);
      if (url.origin !== origin) return route.abort();
      if (url.pathname.startsWith(V1) && route.request().method() === "GET") requests.push(`${url.pathname}${url.search}`);
      return route.continue();
    });
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      // 500 simulado e recursos recusados aparecem como "Failed to load resource": esperados nos testes de erro.
      if (["error", "warning"].includes(message.type()) && !/Failed to load resource|hero-bg-\d+\.webp was preloaded/.test(message.text())) problems.push(message.text());
    });
  });
  afterEach(async () => {
    server.state.failing = false;
    const stored = await readBrowserStorage(page).catch(() => "");
    await context.close();
    expect(supabase).toEqual([]);
    expect(problems).toEqual([]);
    // Nenhum pedido identifica empresa, conta ou responsável; nada do Dashboard fica no aparelho.
    for (const request of requests.filter((item) => /\/(dashboard|inspections)/.test(item))) expect(request).not.toMatch(/tenant|account|responsible|scope=/i);
    for (const secret of secrets) expect(stored).not.toContain(secret);
  });

  // ---------------------------------------------------------------------------
  // Ajudantes
  // ---------------------------------------------------------------------------

  const shows = (text: string | RegExp, timeout = 15_000) =>
    page.getByText(text).filter({ visible: true }).first().waitFor({ timeout }).then(
      () => true,
      () => false,
    );
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" }).filter({ visible: true });
  const body = () => page.locator("main").innerText();
  /** Valor do cartão de indicador cujo título é `title`. */
  const card = (title: string) =>
    page.waitForFunction(
      (heading) => {
        const label = [...document.querySelectorAll("main p.ui-microlabel")].find((node) => node.textContent === heading);
        return label?.nextElementSibling?.classList.contains("ui-metric") ? label.nextElementSibling.textContent : null;
      },
      title,
      { timeout: 15_000 },
    ).then((handle) => handle.jsonValue() as Promise<string>);
  /** Legenda do gráfico de marcas: "Marca (n)". */
  const brands = async () => {
    await page.locator("main ul.ui-grid-hairline li").first().waitFor({ timeout: 15_000 });
    return (await page.locator("main ul.ui-grid-hairline li").allInnerTexts()).map((text) => text.replace(/\s+/g, " ").replace(/\s*\d+%\s*/, " ").trim());
  };
  /** Números das últimas vistorias, na ordem. */
  const recent = async () => {
    await page.locator('main a[href^="/vistorias/"]').first().waitFor({ timeout: 15_000 });
    return page.locator('main a[href^="/vistorias/"] .ui-icon-box').allInnerTexts();
  };
  const goToDashboard = () => page.locator('a[href="/dashboard"]').filter({ visible: true }).first().click();
  const dashboardRequests = () => requests.filter((request) => DASHBOARD_PATHS.some((path) => request.startsWith(path)));
  const signOut = async () => {
    await button("Abrir menu da conta").first().click();
    await page.getByRole("menuitem", { name: /Sair/ }).click();
    await page.locator("#email").filter({ visible: true }).waitFor({ timeout: 15_000 });
  };

  async function login(email: string) {
    await page.goto(`${origin}/dashboard`);
    await signIn(page, email);
    await page.getByTestId("dashboard-heading").waitFor({ timeout: 30_000 });
  }

  /**
   * Semeado UMA vez (o servidor em memória é o mesmo em todos os testes e só tem as empresas X e Y). Empresa X: 4
   * vistorias do administrador (uma excluída, que não conta) e 2 do vistoriador. Empresa Y: 1 do administrador. Só o
   * último teste grava (cria uma vistoria), e confere a diferença.
   */
  function seed() {
    const n = ++accounts;
    const people = {
      admin: { email: `admin${n}@painel.test`, id: "" },
      inspector: { email: `vistoriador${n}@painel.test`, id: "" },
    };
    people.admin.id = server.person(people.admin.email, { X: "SUPER_ADMIN", Y: "SUPER_ADMIN" });
    people.inspector.id = server.person(people.inspector.email, { X: "INSPECTOR" });
    const brand = (name: string) => `${name}${n}`;
    const add = (tenant: "X" | "Y", who: keyof typeof people, fields: Record<string, unknown>) => server.add(tenant, people[who].id, fields);
    add("X", "admin", { brand: brand("Fiat"), model: "Argo", plate: `ADM${n}001`, client_name: `Ana ${n}`, inspection_date: day(1) });
    add("X", "admin", { brand: ` ${brand("FIAT")} `.toLowerCase(), model: "Uno", client_name: `Bia ${n}`, inspection_date: day(2), status: "COMPLETED" });
    add("X", "admin", { brand: null, client_name: `Caio ${n}` });
    add("X", "admin", { brand: brand("Honda"), client_name: `Excluída ${n}`, inspection_date: day(3), deleted_at: new Date().toISOString() });
    add("X", "inspector", { brand: brand("Volks"), model: "Gol", plate: `VIS${n}001`, client_name: `Davi ${n}`, inspection_date: day(1) });
    add("X", "inspector", { brand: brand("Volks"), model: "Polo", client_name: `Eva ${n}`, inspection_date: day(7), status: "ARCHIVED" });
    add("Y", "admin", { brand: brand("SóDaY"), model: "Kwid", client_name: `Fábio ${n}`, inspection_date: day(5) });
    return { people, brand, n };
  }

  // ---------------------------------------------------------------------------
  // Cenários
  // ---------------------------------------------------------------------------

  it("SUPER_ADMIN: os três indicadores e as últimas vistorias da EMPRESA, um pedido por indicador, receita indisponível", async () => {
    const { people, brand, n } = data;
    secrets = [`Ana ${n}`, brand("Fiat"), brand("Volks")];
    await login(people.admin.email);

    expect(await shows("Empresa")).toBe(true);
    expect(await card("Total vistorias")).toBe("5"); // 3 do administrador + 2 do vistoriador; a excluída não conta
    expect(await card("Em andamento")).toBe("3"); // rascunhos
    expect(await card("Faturamento (ano)")).toBe("Indisponível");
    expect(await shows("Receitas ainda não estão disponíveis no modo Torres.")).toBe(true);
    // Marcas: caixa e espaços normalizados; a sem marca fica fora do gráfico; a excluída e a da empresa Y nunca aparecem.
    expect(await brands()).toEqual([`${brand("Fiat")} (2)`, `${brand("Volks")} (2)`]);
    expect(await body()).not.toMatch(new RegExp(`${brand("Honda")}|${brand("SóDaY")}|Fábio ${n}|Excluída ${n}`));
    // Últimas vistorias: a lista da empresa (sem arquivadas), da mais nova para a mais antiga.
    expect((await recent()).length).toBe(4);
    expect(await shows(`Davi ${n}`, 1_000)).toBe(true);
    // Evolução mensal do ano corrente, com a navegação por semestre do gráfico original.
    expect(await shows(/Visão mensal/)).toBe(true);
    expect(await page.locator("main .recharts-surface").count()).toBeGreaterThanOrEqual(1);
    expect(await shows(`Sem vistorias registradas em ${YEAR}`, 1_000)).toBe(false);

    // Sem pedidos duplicados entre os blocos: cada indicador é pedido o mesmo número de vezes, uma por montagem. O
    // StrictMode do servidor de desenvolvimento monta a árvore duas vezes e a primeira busca é cancelada (o mesmo
    // acontece com a sessão, a identidade e a listagem de vistorias): no máximo 2, e nada novo depois de carregado.
    const perEndpoint = () => {
      const counts = new Map<string, number>();
      for (const request of [...dashboardRequests(), ...requests.filter((item) => item.startsWith(`${V1}/inspections?`))]) counts.set(request, (counts.get(request) ?? 0) + 1);
      return counts;
    };
    const counts = perEndpoint();
    expect([...counts.keys()].sort()).toEqual([
      `${V1}/dashboard/brands`,
      `${V1}/dashboard/monthly?year=${YEAR}`,
      `${V1}/dashboard/summary`,
      `${V1}/inspections?limit=5&offset=0&sort=createdAt`,
    ]);
    expect(new Set(counts.values()).size).toBe(1);
    expect(Math.max(...counts.values())).toBeLessThanOrEqual(2);
    await page.waitForTimeout(1_500);
    expect(perEndpoint()).toEqual(counts);
  });

  it("INSPECTOR: só as vistorias em que é o responsável, com textos pessoais e o aviso do painel pessoal", async () => {
    const { people, brand, n } = data;
    secrets = [`Davi ${n}`, brand("Volks")];
    await login(people.inspector.email);

    expect(await shows("Seu painel pessoal")).toBe(true);
    expect(await card("Suas vistorias")).toBe("2"); // a rascunho e a arquivada
    expect(await card("Suas em andamento")).toBe("1");
    expect(await card("Seu faturamento (ano)")).toBe("Indisponível");
    expect(await brands()).toEqual([`${brand("Volks")} (2)`]);
    expect(await shows("Suas últimas vistorias")).toBe(true);
    expect((await recent()).length).toBe(1); // a arquivada não está na listagem padrão
    expect(await body()).not.toMatch(new RegExp(`${brand("Fiat")}|Ana ${n}|Bia ${n}|Caio ${n}|Total vistorias`));
    expect(await page.getByRole("link", { name: "Ver minhas vistorias" }).count()).toBe(1);
  });

  it("sem dados: cada bloco mostra o seu estado vazio, sem números inventados", async () => {
    const email = `vazio${++accounts}@painel.test`;
    server.person(email, { X: "INSPECTOR" });
    await login(email);

    expect(await card("Suas vistorias")).toBe("0");
    expect(await card("Suas em andamento")).toBe("0");
    expect(await shows(`Sem vistorias registradas em ${YEAR}`)).toBe(true);
    expect(await shows("Sem dados ainda")).toBe(true);
    expect(await shows("Nenhuma vistoria encontrada")).toBe(true);
    expect(await page.getByRole("alert").count()).toBe(0);
  });

  it("erro em todos os blocos e nova tentativa: mensagem sem detalhe técnico, depois os dados", async () => {
    const { people, brand } = data;
    await login(people.admin.email);
    expect(await card("Total vistorias")).toBe("5");

    // Banco falhando (500) e a página recarregada: a sessão continua, os quatro blocos são pedidos de novo e falham.
    server.state.failing = true;
    await page.reload();
    await page.getByTestId("dashboard-heading").waitFor({ timeout: 30_000 });
    await page.getByRole("alert").nth(3).waitFor({ timeout: 15_000 });
    expect(await page.getByRole("alert").allInnerTexts()).toEqual(Array(4).fill("Não foi possível carregar os indicadores. Tente novamente."));
    expect(await button("Tentar novamente").count()).toBe(4);
    expect(await body()).not.toMatch(/banco indisponível|500|SQL/i);
    expect(await body()).not.toContain(brand("Fiat"));

    server.state.failing = false;
    for (let i = 0; i < 4; i += 1) await button("Tentar novamente").first().click();
    expect(await card("Total vistorias")).toBe("5");
    expect(await brands()).toEqual([`${brand("Fiat")} (2)`, `${brand("Volks")} (2)`]);
    expect((await recent()).length).toBe(4);
    expect(await page.getByRole("alert").count()).toBe(0);
  });

  it("troca de empresa e logout: nada da empresa ou da conta anterior aparece", async () => {
    const { people, brand, n } = data;
    secrets = [`Ana ${n}`, brand("Fiat"), brand("SóDaY")];
    await login(people.admin.email);
    expect(await brands()).toEqual([`${brand("Fiat")} (2)`, `${brand("Volks")} (2)`]);

    // Empresa Y: só a vistoria dela, nunca as da X (nem durante a troca).
    await page.getByRole("link", { name: /Trocar de empresa/ }).first().click();
    await page.locator("main ul button:enabled").first().click();
    await page.getByRole("link", { name: /Trocar de empresa/ }).first().waitFor({ timeout: 15_000 });
    await goToDashboard();
    await page.getByTestId("dashboard-heading").waitFor({ timeout: 15_000 });
    expect(await card("Total vistorias")).toBe("1");
    expect(await brands()).toEqual([`${brand("SóDaY")} (1)`]);
    expect(await body()).not.toMatch(new RegExp(`${brand("Fiat")}|${brand("Volks")}|Ana ${n}|Davi ${n}`));

    // Logout e outra conta (vistoriador da X): nada do administrador nem da empresa Y.
    await signOut();
    await signIn(page, people.inspector.email);
    await page.getByTestId("dashboard-heading").waitFor({ timeout: 30_000 });
    expect(await card("Suas vistorias")).toBe("2");
    expect(await brands()).toEqual([`${brand("Volks")} (2)`]);
    expect(await body()).not.toMatch(new RegExp(`${brand("SóDaY")}|${brand("Fiat")}|Fábio ${n}|Ana ${n}`));
  });

  it("criar uma vistoria pela tela atualiza os indicadores ao voltar ao Dashboard (sem esperar o cache vencer)", async () => {
    const { people, brand, n } = data;
    await login(people.admin.email);
    expect(await card("Total vistorias")).toBe("5");
    expect(await card("Em andamento")).toBe("3");

    await page.getByRole("link", { name: "Nova vistoria" }).filter({ visible: true }).first().click();
    await page.getByLabel("Nome", { exact: true }).fill(`Nova ${n}`);
    await page.getByLabel("Marca", { exact: true }).fill(brand("Volks"));
    await page.getByLabel("Data", { exact: true }).fill(day(4));
    await button("Criar vistoria").click();
    await page.getByRole("link", { name: "Voltar para Vistorias" }).waitFor({ timeout: 15_000 });

    const before = dashboardRequests().length;
    await goToDashboard();
    await page.getByTestId("dashboard-heading").waitFor({ timeout: 15_000 });
    await page.waitForFunction(
      () => [...document.querySelectorAll("main p.ui-microlabel")].find((node) => node.textContent === "Total vistorias")?.nextElementSibling?.textContent === "6",
      undefined,
      { timeout: 15_000 },
    );
    expect(await card("Em andamento")).toBe("4");
    expect(await brands()).toEqual([`${brand("Volks")} (3)`, `${brand("Fiat")} (2)`]);
    expect(await shows(`Nova ${n}`)).toBe(true);
    expect(dashboardRequests().length).toBeGreaterThan(before); // pedidos novos, não o cache antigo
  });
}, 120_000);
