// @vitest-environment node
import type { BrowserContext, Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readBrowserStorage, signIn, startTorresBrowserApp, type TorresBrowserApp } from "../helpers/torres-browser-app";

/**
 * P1.6.4.5 — resolução do conflito de versão no Chrome, com o aplicativo e o servidor Torres REAIS sobre dados em
 * memória (torres-browser-app.ts). Só sob pedido: TORRES_BROWSER_TESTS=1.
 */

const V1 = "/api/v1/vistoria";
const PERSONAL = /Ana Sigilosa|Bia Reservada|Carla Secreta|123\.?456\.?789|ana@sigilo|ABC1D23/i;
const FULL = {
  client_name: "Ana Sigilosa",
  client_document: "12345678909",
  client_email: "ana@sigilo.test",
  plate: "ABC1D23",
  location: "Pátio 2",
  brand: "Fiat",
  model: "Argo",
  color: "Prata",
};
type Row = ReturnType<TorresBrowserApp["server"]["add"]>;

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("conflito de versão no Chrome", () => {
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
  let patches: Array<Record<string, unknown>>;
  /** Buscas do detalhe. Em desenvolvimento, o StrictMode do React faz duas na abertura da edição (a primeira é cancelada). */
  let gets: number;
  /** O que fazer com a busca do detalhe. */
  let onDetail: "continue" | "fail" | Promise<void>;
  beforeEach(async () => {
    [problems, supabase, patches, gets, onDetail] = [[], [], [], 0, "continue"];
    context = await app.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo" });
    page = await context.newPage();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      if (/supabase/i.test(url.href)) supabase.push(url.pathname);
      if (url.origin !== app.origin) return route.abort();
      if (url.pathname.startsWith(`${V1}/inspections/`)) {
        if (method === "PATCH") patches.push(route.request().postDataJSON() as Record<string, unknown>);
        // Só a busca da vistoria: os resumos do checklist (P1.6.5) e do laudo (P1.6.10) no detalhe não são busca de conflito.
        if (method === "GET" && !/\/(checklist|laudo)$/.test(url.pathname)) {
          gets += 1;
          if (onDetail === "fail") return route.abort();
          if (onDetail !== "continue") {
            const response = await route.fetch();
            await onDetail;
            return route.fulfill({ response }).catch(() => undefined); // a página pode já ter saído
          }
        }
      }
      return route.continue();
    });
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      if (["error", "warning"].includes(message.type()) && !/Failed to load resource|hero-bg-\d+\.webp was preloaded/.test(message.text())) problems.push(message.text());
      if (PERSONAL.test(message.text())) problems.push("dado pessoal no console");
    });
  });
  afterEach(async () => {
    const stored = await readBrowserStorage(page);
    await context.close();
    expect(stored).not.toMatch(PERSONAL);
    expect(app.server.logs.join("")).not.toMatch(PERSONAL);
    expect(supabase).toEqual([]);
    expect(problems).toEqual([]);
    for (const body of patches) expect(Object.keys(body).join()).not.toMatch(/tenant|account|membership|status|number/i);
  });

  const shows = (text: string | RegExp, timeout = 15_000) =>
    page.getByText(text).filter({ visible: true }).first().waitFor({ timeout }).then(
      () => true,
      () => false,
    );
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
  const at = () => new URL(page.url()).pathname;
  const field = (label: string) => page.getByLabel(label, { exact: true });
  const group = (label: string) => page.getByRole("group", { name: label, exact: true });
  const pick = (label: string, choice: "mine" | "server") =>
    group(label)
      .getByRole("radio", { name: choice === "mine" ? /Manter minha alteração/ : /Usar o valor atual do servidor/ })
      .check();
  const question = () => page.getByRole("dialog").getByText("Descartar as alterações?");
  const signOut = async () => {
    await button("Abrir menu da conta").filter({ visible: true }).first().click();
    await page.getByRole("menuitem", { name: /Sair/ }).click();
  };
  /** Valores do formulário, pelo nome do campo. */
  const formValues = () =>
    page.locator("form").evaluate((form) => Object.fromEntries([...form.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")].map(({ name, value }) => [name, value])));
  /** Conta nova, uma vistoria dela na empresa X e a edição aberta. */
  async function open(fields: Partial<Row> = FULL) {
    const email = `conta${++accounts}@x.test`;
    const id = app.server.person(email, { X: "INSPECTOR", Y: "INSPECTOR" });
    const row = app.server.add("X", id, fields);
    await page.goto(`${app.origin}/vistorias/${row.id}/editar`);
    await signIn(page, email);
    await button("Salvar alterações").waitFor({ timeout: 30_000 });
    return row;
  }
  /** Outra pessoa salva antes. */
  const changeElsewhere = (row: Row, fields: Partial<Row>) => Object.assign(row, fields, { row_version: Number(row.row_version) + 1 });
  /** Edição local que vai dar conflito, já com o 409 na tela. */
  async function conflictWith(row: Row, mine: Record<string, string>, theirs: Partial<Row>) {
    for (const [label, value] of Object.entries(mine)) await field(label).fill(value);
    changeElsewhere(row, theirs);
    await button("Salvar alterações").click();
    expect(await shows("A vistoria foi alterada em outro lugar")).toBe(true);
  }

  it("vários conflitos: compara, decide campo a campo e só salva com o clique, sobre a versão nova", async () => {
    const row = await open();
    await conflictWith(row, { Nome: "Bia Reservada", Cor: "Azul", Modelo: "Pulse", Local: "Pátio 9" }, { client_name: "Carla Secreta", color: "Verde", brand: "VW", location: "Pátio 9" });
    expect(await button("Salvar alterações").isDisabled()).toBe(true);
    await button("Buscar a versão atual").click();
    expect(await shows("Compare com a versão atual")).toBe(true);

    // Só os campos mudados dos dois lados, com os dois valores; o resto, sem diferença exibida.
    const panel = page.locator("section", { hasText: "Compare com a versão atual" });
    expect(await panel.getByRole("group").allInnerTexts()).toHaveLength(2);
    for (const text of ["Bia Reservada", "Carla Secreta", "Azul", "Verde", "Atualizados com a versão atual, sem conflito: Local, Marca."]) expect(await panel.innerText()).toContain(text);
    expect(await panel.innerText()).not.toMatch(/Pulse|VW|Fiat|Argo/);
    // Nada decidido: nada aplicado, nada salvo; o que foi digitado continua na tela, travado.
    expect(await shows("Falta decidir 2 campos.")).toBe(true);
    expect(await button("Aplicar ao formulário").isDisabled()).toBe(true);
    expect(await button("Salvar alterações").isDisabled()).toBe(true);
    expect(await field("Nome").isDisabled()).toBe(true);
    expect(await formValues()).toMatchObject({ clientName: "Bia Reservada", color: "Azul", model: "Pulse", brand: "Fiat" });

    await pick("Nome do cliente", "mine");
    expect(await shows("Falta decidir 1 campo.")).toBe(true);
    expect(await button("Aplicar ao formulário").isDisabled()).toBe(true);
    await pick("Cor", "server");
    expect(await shows("Todos os conflitos foram resolvidos.")).toBe(true);
    await button("Aplicar ao formulário").click();
    expect(await shows("Nada foi salvo ainda")).toBe(true);
    expect(await formValues()).toMatchObject({ clientName: "Bia Reservada", color: "Verde", model: "Pulse", brand: "VW", location: "Pátio 9", plate: "ABC1D23" });
    await page.waitForTimeout(500);
    expect(patches).toHaveLength(1);
    expect(row).toMatchObject({ client_name: "Carla Secreta", model: "Argo" });

    await button("Salvar alterações").click();
    expect(await shows("Somente para consulta.")).toBe(true);
    expect(patches).toEqual([
      { rowVersion: 1, clientName: "Bia Reservada", color: "Azul", model: "Pulse", location: "Pátio 9" },
      { rowVersion: 2, clientName: "Bia Reservada", model: "Pulse" },
    ]);
    const detail = await page.locator("main").innerText();
    for (const text of ["Bia Reservada", "Verde", "Pulse", "VW", "Pátio 9"]) expect(detail).toContain(text);
  });

  it("aceitar o servidor em tudo: o formulário fica igual à versão atual, e sair não pergunta", async () => {
    const row = await open();
    await conflictWith(row, { Cor: "Azul" }, { color: "Verde" });
    await button("Buscar a versão atual").click();
    await pick("Cor", "server");
    await button("Aplicar ao formulário").click();
    expect(await shows("O formulário agora é igual à versão atual.")).toBe(true);
    expect(await field("Cor").inputValue()).toBe("Verde");
    await page.getByRole("link", { name: "Cancelar" }).click();
    expect(await shows("Somente para consulta.")).toBe(true);
    expect(patches).toHaveLength(1);
  });

  it("novo 409 depois de resolver: o fluxo se repete, sem perder o digitado", async () => {
    const row = await open();
    await conflictWith(row, { Cor: "Azul" }, { color: "Verde" });
    await button("Buscar a versão atual").click();
    await pick("Cor", "mine");
    await button("Aplicar ao formulário").click();
    changeElsewhere(row, { color: "Amarelo" });
    await button("Salvar alterações").click();
    expect(await shows("A vistoria foi alterada em outro lugar")).toBe(true);
    expect(await field("Cor").inputValue()).toBe("Azul");
    await button("Buscar a versão atual").click();
    expect(await group("Cor").innerText()).toContain("Amarelo");
    await pick("Cor", "mine");
    await button("Aplicar ao formulário").click();
    await button("Salvar alterações").click();
    expect(await shows("Somente para consulta.")).toBe(true);
    expect(patches.map((patch) => patch.rowVersion)).toEqual([1, 2, 3]);
    expect(row).toMatchObject({ color: "Azul", row_version: 4 });
  });

  it("falha ao buscar: avisa, mantém o digitado e deixa buscar de novo", async () => {
    const row = await open();
    await conflictWith(row, { Nome: "Bia Reservada" }, { client_name: "Carla Secreta" });
    onDetail = "fail";
    await button("Buscar a versão atual").click();
    expect(await shows("Não foi possível buscar a versão atual.")).toBe(true);
    expect(await field("Nome").inputValue()).toBe("Bia Reservada");
    expect(await button("Salvar alterações").isDisabled()).toBe(true);
    onDetail = "continue";
    await button("Buscar de novo").click();
    expect(await shows("Compare com a versão atual")).toBe(true);
    expect(await field("Nome").inputValue()).toBe("Bia Reservada");
    expect(patches).toHaveLength(1);
  });

  it("descarte durante a resolução: pergunta, e ficar mantém tudo", async () => {
    const row = await open();
    await conflictWith(row, { Nome: "Bia Reservada" }, { client_name: "Carla Secreta" });
    await button("Buscar a versão atual").click();
    await pick("Nome do cliente", "mine");
    await page.getByRole("link", { name: "Voltar para a vistoria" }).click();
    await question().waitFor();
    await button("Continuar editando").click();
    await question().waitFor({ state: "hidden" });
    const unload = page.waitForEvent("dialog");
    void page.reload().catch(() => undefined);
    const warning = await unload;
    expect(warning.type()).toBe("beforeunload");
    await warning.dismiss();
    expect(at()).toBe(`/vistorias/${row.id}/editar`);
    expect(await shows("Todos os conflitos foram resolvidos.")).toBe(true);
    expect(await field("Nome").inputValue()).toBe("Bia Reservada");
    // Depois de aplicar, a alteração ainda não salva continua protegida.
    await button("Aplicar ao formulário").click();
    await page.getByRole("link", { name: "Cancelar" }).click();
    await question().waitFor();
    await button("Descartar").click();
    expect(await shows("Carla Secreta")).toBe(true);
    expect(patches).toHaveLength(1);
  });

  it.each(["troca de empresa", "logout"])("%s durante a busca: a resposta não aparece em lugar nenhum", async (change) => {
    const row = await open();
    await conflictWith(row, { Nome: "Bia Reservada" }, { client_name: "Carla Secreta" });
    let release!: () => void;
    onDetail = new Promise((resolve) => (release = resolve));
    const before = gets;
    await button("Buscar a versão atual").click();
    expect(await shows("Buscando a versão atual…")).toBe(true);
    if (change === "logout") await signOut();
    else await page.getByRole("link", { name: /Trocar de empresa/ }).first().click();
    await question().waitFor();
    await button("Descartar").click();
    if (change === "logout") await page.locator("#email").filter({ visible: true }).waitFor({ timeout: 15_000 });
    else await page.locator("main ul button:enabled").first().click();
    onDetail = "continue";
    release();
    await page.waitForTimeout(700);
    expect(await page.locator("body").innerText()).not.toMatch(/Carla Secreta|Bia Reservada|Compare com a versão atual/);
    expect(patches).toHaveLength(1);
    expect(gets).toBe(before + 1);
  });

  it("vistoria arquivada no meio do caminho: a busca mostra que não é mais rascunho e nada é liberado", async () => {
    const row = await open();
    await conflictWith(row, { Cor: "Azul" }, { color: "Verde", status: "ARCHIVED" });
    await button("Buscar a versão atual").click();
    expect(await shows("Esta vistoria não é mais um rascunho")).toBe(true);
    expect(await button("Aplicar ao formulário").count()).toBe(0);
    expect(await button("Salvar alterações").isDisabled()).toBe(true);
    expect(await field("Cor").inputValue()).toBe("Azul");
  });

  it("regressão: edição sem conflito continua salvando direto, com uma requisição", async () => {
    const row = await open();
    const before = gets;
    await field("Cor").fill("Azul");
    await button("Salvar alterações").click();
    expect(await shows("Somente para consulta.")).toBe(true);
    expect(patches).toEqual([{ rowVersion: 1, color: "Azul" }]);
    expect(gets).toBe(before); // o detalhe vem do que foi salvo; nenhuma busca de conflito
    expect(row.row_version).toBe(2);
  });

  it("360 px: a comparação cabe na tela", async () => {
    await page.setViewportSize({ width: 360, height: 740 });
    const row = await open();
    await conflictWith(row, { Nome: "Bia Reservada", Cor: "Azul" }, { client_name: "Carla Secreta", color: "Verde" });
    await button("Buscar a versão atual").click();
    await pick("Cor", "mine");
    await pick("Nome do cliente", "server");
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await button("Aplicar ao formulário").click();
    expect(await field("Nome").inputValue()).toBe("Carla Secreta");
  });
}, 90_000);
