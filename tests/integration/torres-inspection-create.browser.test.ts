// @vitest-environment node
import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createSocketServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createInspectionsServer } from "../helpers/torres-inspections-server";

/**
 * P1.6.4.3 — tela de criação de vistoria no Chrome: aplicativo REAL (Vite em memória, `envDir` vazio: nenhum
 * .env é lido) e servidor Torres REAL sobre dados em memória. Sem PostgreSQL e sem rede externa.
 *
 * Só sob pedido, porque exige o Google Chrome instalado: TORRES_BROWSER_TESTS=1.
 */

const V1 = "/api/v1/vistoria";
/** Porta livre, escolhida pelo sistema: a origem precisa ser conhecida antes de o servidor subir. */
async function freePort(): Promise<number> {
  const probe = createSocketServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
const PERSONAL = /Ana Sigilosa|123\.?456\.?789|98765|ana@sigilo|ABC1D23/i;

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("nova vistoria no Chrome", () => {
  let server: Awaited<ReturnType<typeof createInspectionsServer>>;
  let vite: ViteDevServer;
  let browser: Browser;
  let origin: string;
  const dirs: string[] = [];
  let accounts = 0;

  beforeAll(async () => {
    const port = await freePort();
    origin = `http://127.0.0.1:${port}`;
    server = await createInspectionsServer(origin);
    await server.app.listen({ host: "127.0.0.1", port: 0 });
    const target = `http://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`;
    for (const name of ["env", "vite"]) dirs.push(mkdtempSync(path.join(tmpdir(), `torres-nova-${name}-`)));
    process.env.VITE_AUTH_PROVIDER = "torres";
    vite = await createServer({
      configFile: path.resolve(__dirname, "../../vite.config.ts"),
      root: path.resolve(__dirname, "../.."),
      envDir: dirs[0]!,
      cacheDir: dirs[1]!,
      logLevel: "error",
      server: { host: "127.0.0.1", port, strictPort: true, hmr: false, proxy: { "/api": { target, changeOrigin: false } } },
    });
    await vite.listen();
    browser = await chromium.launch({ channel: "chrome", headless: true });
    // Primeira carga: o Vite prepara as dependências fora do tempo dos testes.
    const warm = await browser.newPage();
    await warm.goto(`${origin}/login`, { timeout: 120_000 });
    await warm.locator("#email").first().waitFor({ state: "attached", timeout: 60_000 });
    await warm.close();
  }, 180_000);
  afterAll(async () => {
    delete process.env.VITE_AUTH_PROVIDER;
    await browser?.close();
    await vite?.close();
    await server?.app.close();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  let context: BrowserContext;
  let page: Page;
  let problems: string[];
  let supabase: string[];
  let posts: string[];
  /** O que fazer com o POST da criação. Padrão: seguir normalmente. */
  let onCreate: "continue" | "lose-response" | Promise<void>;
  let onTypes: "continue" | "fail";
  beforeEach(async () => {
    [problems, supabase, posts, onCreate, onTypes] = [[], [], [], "continue", "continue"];
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo" });
    page = await context.newPage();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (/supabase/i.test(url.href)) supabase.push(url.pathname);
      if (url.origin !== origin) return route.abort();
      if (url.pathname === `${V1}/inspection-types` && onTypes === "fail") return route.abort();
      if (url.pathname === `${V1}/inspections` && route.request().method() === "POST") {
        posts.push(route.request().postData() ?? "");
        if (onCreate === "continue") return route.continue();
        const response = await route.fetch(); // o servidor já gravou
        if (onCreate === "lose-response") return route.abort();
        await onCreate;
        return route.fulfill({ response }).catch(() => undefined); // a página pode já ter saído
      }
      return route.continue();
    });
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      // O segundo é do index.html (imagem da página inicial pré-carregada) e depende só do tempo de tela aberta.
      if (["error", "warning"].includes(message.type()) && !/Failed to load resource|hero-bg-\d+\.webp was preloaded/.test(message.text())) problems.push(message.text());
      if (PERSONAL.test(message.text())) problems.push("dado pessoal no console");
    });
  });
  afterEach(async () => {
    const stored = await page.evaluate(async () => {
      const names = (await indexedDB.databases()).map((database) => database.name!);
      const contents = await Promise.all(
        names.map(
          (name) =>
            new Promise<unknown>((resolve) => {
              const open = indexedDB.open(name);
              open.onsuccess = () => {
                const stores = [...open.result.objectStoreNames];
                if (stores.length === 0) return resolve([]);
                const all = stores.map((store) => open.result.transaction(store).objectStore(store).getAll());
                all.at(-1)!.onsuccess = () => resolve(all.map((request) => request.result as unknown));
              };
            }),
        ),
      );
      return JSON.stringify([{ ...localStorage }, { ...sessionStorage }, contents, history.state, location.href]);
    });
    await context.close();
    expect(stored).not.toMatch(PERSONAL);
    expect(server.logs.join("")).not.toMatch(PERSONAL);
    expect(supabase).toEqual([]);
    expect(problems).toEqual([]);
    for (const body of posts) expect(body).not.toMatch(/tenant|account|membership|N\/A/i);
  });

  const shows = (text: string | RegExp, timeout = 15_000) =>
    page.getByText(text).filter({ visible: true }).first().waitFor({ timeout }).then(
      () => true,
      () => false,
    );
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
  const at = () => new URL(page.url()).pathname;
  const field = (label: string) => page.getByLabel(label, { exact: true });
  /** Parada a rolagem (é animada), o campo está na tela e nada (cabeçalho ou menu fixos) o cobre? */
  const uncovered = (label: string) =>
    field(label).evaluate(async (element) => {
      const position = () => element.getBoundingClientRect().top;
      for (let last = Number.NaN; last !== position(); ) {
        last = position();
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      const { left, top, width, height } = element.getBoundingClientRect();
      return document.elementFromPoint(left + width / 2, top + height / 2) === element;
    });
  const submit = () => button("Criar vistoria").click();
  async function signIn(email: string) {
    await page.locator("#email").filter({ visible: true }).waitFor({ timeout: 30_000 });
    const consent = page.getByRole("button", { name: /aceitar|entendi|recusar/i }).first();
    if (await consent.isVisible().catch(() => false)) await consent.click();
    await page.locator("#email").filter({ visible: true }).fill(email);
    await page.locator("#password").filter({ visible: true }).fill("frase simples");
    const terms = page.locator("form input[type=checkbox]").filter({ visible: true });
    if (!(await terms.isChecked())) await terms.check();
    await button(/Entrar no painel/).filter({ visible: true }).click();
  }
  /** Conta nova, já na tela de criação. */
  async function open(roles: Parameters<typeof server.person>[1] = { X: "INSPECTOR" }) {
    const email = `conta${++accounts}@x.test`;
    const id = server.person(email, roles);
    await page.goto(`${origin}/vistorias/nova`);
    await signIn(email);
    await page.getByTestId("nova-vistoria-heading").waitFor({ timeout: 30_000 });
    return { id, email };
  }
  async function fillPersonal() {
    await field("Nome").fill("Ana Sigilosa");
    await field("CPF/CNPJ").fill("123.456.789-09");
    await field("Telefone").fill("(11) 98765-4321");
    await field("E-mail").fill("ana@sigilo.test");
    await field("Placa").fill("abc-1d23");
  }

  it("cria com todos os campos, abre o detalhe e aparece na listagem; voltar não reabre o formulário", async () => {
    server.activeType("X", "Tipo da X");
    server.activeType("Y", "Tipo da Y");
    await open();
    await fillPersonal();
    await field("Tipo de vistoria").selectOption({ label: "Tipo da X" });
    expect(await field("Tipo de vistoria").innerText()).not.toContain("Tipo da Y");
    await field("Data").fill("2026-12-01");
    await field("Hora").fill("09:30");
    await field("Local").fill("Pátio 2");
    for (const [label, value] of [["Chassi", "9bwzzz377vt004251"], ["Renavam", "123.456.789-01"], ["Marca", "Fiat"], ["Modelo", "Argo"], ["Versão", "Drive"], ["Cor", "Prata"], ["Combustível", "Flex"], ["Ano de fabricação", "2024"], ["Ano do modelo", "2025"], ["Quilometragem", "0"]] as const) {
      await field(label).fill(value);
    }
    await field("Situação").selectOption("LEILAO");
    await submit();
    expect(await shows("Somente para consulta.")).toBe(true);
    const detail = await page.locator("main").innerText();
    for (const text of ["01/12/2026", "09:30", "Pátio 2", "Ana Sigilosa", "***.456.789-**", "ABC1D23", "0 km", "Leilão", "Você"]) expect(detail).toContain(text);
    expect(posts).toHaveLength(1);
    expect(Object.keys(JSON.parse(posts[0]!) as object)).toHaveLength(20);
    await page.getByRole("link", { name: "Voltar para Vistorias" }).click();
    expect(await shows("Mostrando 1–1 de 1")).toBe(true);
    await page.goBack();
    expect(await shows("Somente para consulta.")).toBe(true);
  });

  it("entrada pela listagem; vazio é recusado; cada erro no seu campo, com foco no primeiro; teclado", async () => {
    await open();
    await page.goto(`${origin}/vistorias`);
    await page.getByRole("link", { name: "Nova vistoria" }).click();
    await submit();
    expect(await shows("Preencha ao menos um campo")).toBe(true);
    await field("E-mail").fill("sem-arroba");
    await field("Placa").fill("AB%");
    await field("Placa").press("Enter");
    expect(await shows("Informe um e-mail válido.")).toBe(true);
    expect(await shows("Use só letras e números, até 10 caracteres.")).toBe(true);
    expect(await field("E-mail").getAttribute("aria-invalid")).toBe("true");
    expect(await field("E-mail").evaluate((element) => element === document.activeElement)).toBe(true);
    expect(await uncovered("E-mail")).toBe(true);
    expect(posts).toEqual([]);

    // Data pela metade não pode ser descartada em silêncio.
    await field("E-mail").fill("");
    await field("Placa").fill("");
    await field("Data").focus();
    await page.keyboard.type("12");
    await submit();
    expect(await shows("Complete o preenchimento ou apague.")).toBe(true);
    expect(posts).toEqual([]);
    await field("Data").fill("2026-12-01");

    await field("Local").focus();
    await page.keyboard.type("Pátio 9");
    await page.keyboard.press("Tab");
    expect(await field("Nome").evaluate((element) => element === document.activeElement)).toBe(true);
    await page.keyboard.press("Enter");
    expect(await shows("Somente para consulta.")).toBe(true);
    expect(JSON.parse(posts[0]!)).toEqual({ inspectionDate: "2026-12-01", location: "Pátio 9" });
  });

  it("sem tipos ativos: informa; falha no catálogo: avisa, tenta de novo e não impede criar", async () => {
    onTypes = "fail";
    await open({ Y: "INSPECTOR" });
    expect(await shows("Não foi possível comunicar com o servidor.")).toBe(true);
    expect(await field("Tipo de vistoria").isDisabled()).toBe(true);
    onTypes = "continue";
    await button("Carregar tipos de novo").click();
    await page.waitForFunction(() => document.querySelectorAll('select[name="inspectionTypeId"] option').length > 1);
    await context.unroute("**/*");
    await context.route(`**${V1}/inspection-types*`, (route) => route.fulfill({ json: { items: [], page: { limit: 100, offset: 0, total: 0 } } }));
    await page.reload();
    expect(await shows("Esta empresa não tem tipos de vistoria ativos.", 30_000)).toBe(true);
    await field("Local").fill("Pátio 3");
    await submit();
    expect(await shows("Somente para consulta.")).toBe(true);
  });

  it.each(["segue sem tipo", "escolhe outro", "nenhum tipo resta", "a lista não recarrega"])("tipo retirado depois de escolhido (422), %s: sai do formulário, sem perder o resto", async (after) => {
    const type = (id: string, name: string) => ({ id, name, price: "350.00", sortOrder: 0 });
    // Fora do servidor desta empresa: a criação com ele é recusada de verdade.
    const removed = type(server.activeType("Y"), "Tipo retirado");
    const other = type(server.activeType("X"), "Tipo que fica");
    let items: Array<typeof other> | null = [removed, other];
    await context.route(`**${V1}/inspection-types*`, (route) =>
      items ? route.fulfill({ json: { items, page: { limit: 100, offset: 0, total: items.length } } }) : route.abort(),
    );
    await open();
    await fillPersonal();
    await field("Tipo de vistoria").selectOption({ label: removed.name });
    items = after === "nenhum tipo resta" ? [] : after === "a lista não recarrega" ? null : [other];
    await submit();
    expect(await shows("Este tipo de vistoria não está mais disponível.")).toBe(true);
    if (after === "nenhum tipo resta") expect(await shows("Esta empresa não tem tipos de vistoria ativos.")).toBe(true);
    else if (after === "a lista não recarrega") expect(await shows("Não foi possível comunicar com o servidor.")).toBe(true);
    else await page.waitForFunction(() => document.querySelectorAll('select[name="inspectionTypeId"] option').length === 2);
    expect(await field("Tipo de vistoria").inputValue()).toBe("");
    expect(await field("Nome").inputValue()).toBe("Ana Sigilosa");
    expect(await field("CPF/CNPJ").inputValue()).toBe("123.456.789-09");

    if (after === "escolhe outro") await field("Tipo de vistoria").selectOption({ label: other.name });
    await submit();
    expect(await shows("Somente para consulta.")).toBe(true);
    const [refused, created] = posts.map((body) => JSON.parse(body) as Record<string, unknown>);
    const { inspectionTypeId, ...rest } = refused!;
    expect(inspectionTypeId).toBe(removed.id);
    expect(created).toEqual(after === "escolhe outro" ? { ...rest, inspectionTypeId: other.id } : rest);
    expect(posts).toHaveLength(2);
  });

  it("nova tentativa: o aviso da anterior sai, qualquer que seja o erro novo", async () => {
    await open();
    const empty = page.getByText("Preencha ao menos um campo para criar a vistoria.");
    await submit();
    await empty.waitFor();
    await field("E-mail").fill("sem-arroba");
    await submit();
    expect(await shows("Informe um e-mail válido.")).toBe(true);
    expect(await empty.count()).toBe(0);
    expect(await field("E-mail").evaluate((element) => element === document.activeElement)).toBe(true);

    await field("E-mail").fill("");
    await submit();
    await empty.waitFor();
    await field("Data").focus();
    await page.keyboard.type("12");
    await submit();
    expect(await shows("Complete o preenchimento ou apague.")).toBe(true);
    expect(await empty.count()).toBe(0);
    expect(posts).toEqual([]);
  });

  it("clique duplo: um só pedido, botão travado e uma vistoria", async () => {
    let release!: () => void;
    onCreate = new Promise((resolve) => (release = resolve));
    await open();
    await fillPersonal();
    await button("Criar vistoria").dblclick();
    await field("Placa").press("Enter").catch(() => undefined);
    expect(await button("Criando…").isDisabled()).toBe(true);
    expect(await field("Nome").isDisabled()).toBe(true);
    await page.waitForTimeout(300);
    expect(posts).toHaveLength(1);
    release();
    expect(await shows("Somente para consulta.")).toBe(true);
    await page.getByRole("link", { name: "Voltar para Vistorias" }).click();
    expect(await shows("Mostrando 1–1 de 1")).toBe(true);
  });

  it("resposta perdida: avisa que pode existir, não oferece repetir, e a listagem mostra a vistoria", async () => {
    await open();
    // A listagem já aberta antes não pode aparecer desatualizada depois.
    await page.getByRole("link", { name: "Cancelar" }).click();
    expect(await shows("Nenhuma vistoria")).toBe(true);
    await page.getByRole("main").getByRole("link", { name: "Nova vistoria" }).click();
    onCreate = "lose-response";
    await fillPersonal();
    await submit();
    expect(await shows("Não foi possível confirmar se a vistoria foi criada")).toBe(true);
    expect(await button(/Criar vistoria|Criando|Tentar/).count()).toBe(0);
    expect(await field("Nome").isDisabled()).toBe(true);
    expect(await field("Nome").inputValue()).toBe("Ana Sigilosa");
    await page.waitForTimeout(500);
    expect(posts).toHaveLength(1);
    await button("Conferir em Vistorias").click();
    expect(await shows("Mostrando 1–1 de 1")).toBe(true);
    expect(await shows("Ana Sigilosa")).toBe(true);
  });

  it("descarte: pergunta ao cancelar, voltar, trocar de empresa, recarregar e sair; vazio não pergunta", async () => {
    await open({ X: "INSPECTOR", Y: "INSPECTOR" });
    await page.getByRole("link", { name: "Cancelar" }).click();
    expect(await shows("Vistorias sob sua responsabilidade.")).toBe(true);
    await page.getByRole("main").getByRole("link", { name: "Nova vistoria" }).click();
    await fillPersonal();

    const question = page.getByRole("dialog").getByText("Descartar o que foi preenchido?");
    const stay = async () => {
      await question.waitFor({ timeout: 10_000 });
      await button("Continuar preenchendo").click();
      await question.waitFor({ state: "hidden" });
      expect(at()).toBe("/vistorias/nova");
      expect(await field("Nome").inputValue()).toBe("Ana Sigilosa");
    };
    await page.getByRole("link", { name: "Cancelar" }).click();
    await stay();
    await page.goBack();
    await stay();
    await page.getByRole("link", { name: /Trocar de empresa/ }).first().click();
    await stay();
    const unload = page.waitForEvent("dialog");
    void page.reload().catch(() => undefined);
    const warning = await unload;
    expect(warning.type()).toBe("beforeunload");
    await warning.dismiss();
    expect(await field("Nome").inputValue()).toBe("Ana Sigilosa");
    const signOut = async () => {
      await button("Abrir menu da conta").filter({ visible: true }).first().click();
      await page.getByRole("menuitem", { name: /Sair/ }).click();
    };
    await signOut();
    await stay();
    await signOut();
    await question.waitFor();
    await button("Descartar").click();
    await page.locator("#email").filter({ visible: true }).waitFor({ timeout: 15_000 });
    expect(posts).toEqual([]);
  });

  it.each(["troca de empresa", "logout"])("%s durante o envio: a tela nova não mostra nada da vistoria", async (change) => {
    let release!: () => void;
    onCreate = new Promise((resolve) => (release = resolve));
    await open({ X: "INSPECTOR", Y: "INSPECTOR" });
    await fillPersonal();
    await submit();
    await button("Criando…").waitFor();
    if (change === "logout") {
      await button("Abrir menu da conta").filter({ visible: true }).first().click();
      await page.getByRole("menuitem", { name: /Sair/ }).click();
    } else await page.getByRole("link", { name: /Trocar de empresa/ }).first().click();
    expect(await shows("A vistoria está sendo criada. Se você sair agora")).toBe(true);
    await button("Descartar").click();
    if (change === "logout") await page.locator("#email").filter({ visible: true }).waitFor({ timeout: 15_000 });
    else {
      await page.locator("main ul button:enabled").first().click();
      await page.locator('a[href="/vistorias"]').filter({ visible: true }).first().click();
      expect(await shows("Nenhuma vistoria")).toBe(true);
    }
    release();
    await page.waitForTimeout(700);
    expect(at()).toBe(change === "logout" ? "/login" : "/vistorias");
    expect(await page.locator("body").innerText()).not.toMatch(PERSONAL);
    expect(posts).toHaveLength(1);
  });

  it("360 px: sem rolagem horizontal, e cria pelo celular", async () => {
    await page.setViewportSize({ width: 360, height: 740 });
    await open();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await field("E-mail").fill("x");
    await submit();
    expect(await shows("Informe um e-mail válido.")).toBe(true);
    expect(await uncovered("E-mail")).toBe(true);
    await field("E-mail").fill("");
    await field("Placa").fill("abc-1d23");
    await submit();
    expect(await shows("Somente para consulta.")).toBe(true);
  });
}, 90_000);
