// @vitest-environment node
import type { BrowserContext, Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readBrowserStorage, signIn, startTorresBrowserApp, type TorresBrowserApp } from "../helpers/torres-browser-app";

/**
 * P1.6.5 — checklist da vistoria no Chrome, com o aplicativo e o servidor Torres REAIS sobre dados em memória
 * (torres-browser-app.ts). Só sob pedido: TORRES_BROWSER_TESTS=1.
 */

const PERSONAL = /Observação Sigilosa|Ana Sigilosa/i;
const A = "Longarina dianteira";
const B = "Longarina traseira";
type Row = ReturnType<TorresBrowserApp["server"]["add"]>;

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("checklist da vistoria no Chrome", () => {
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
  let puts: Array<Record<string, unknown>>;
  /** O que fazer com a gravação de um item. Padrão: seguir normalmente. */
  let onSave: "continue" | "offline";
  beforeEach(async () => {
    [problems, supabase, puts, onSave] = [[], [], [], "continue"];
    context = await app.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo" });
    page = await context.newPage();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (/supabase/i.test(url.href)) supabase.push(url.pathname);
      if (url.origin !== app.origin) return route.abort();
      if (url.pathname.endsWith("/checklist/items") && route.request().method() === "PUT") {
        puts.push(route.request().postDataJSON() as Record<string, unknown>);
        if (onSave === "offline") return route.abort();
      }
      return route.continue();
    });
    page.on("pageerror", (error) => problems.push(error.message));
    page.on("console", (message) => {
      if (["error", "warning"].includes(message.type()) && !/Failed to load resource|hero-bg-\d+\.webp was preloaded/.test(message.text())) problems.push(message.text());
      if (PERSONAL.test(message.text())) problems.push("dado no console");
    });
  });
  afterEach(async () => {
    const stored = await readBrowserStorage(page);
    await context.close();
    expect(stored).not.toMatch(PERSONAL);
    expect(app.server.logs.join("")).not.toMatch(PERSONAL);
    expect(supabase).toEqual([]);
    expect(problems).toEqual([]);
    for (const body of puts) expect(Object.keys(body).sort()).toEqual(["category", "itemName", "notes", "rowVersion", "status"]);
  });

  const shows = (text: string | RegExp, timeout = 15_000) =>
    page.getByText(text).filter({ visible: true }).first().waitFor({ timeout }).then(
      () => true,
      () => false,
    );
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
  const link = (name: string | RegExp) => page.getByRole("link", { name }).filter({ visible: true }).first();
  const at = () => new URL(page.url()).pathname;
  const itemBox = (name: string) => page.getByRole("listitem", { name, exact: true });
  const choose = (name: string, status: "Aprovado" | "Aprovado com Apontamentos" | "Não Avaliado") => itemBox(name).getByRole("button", { name: status, exact: true }).click();
  const pressed = (name: string, status: string) => itemBox(name).getByRole("button", { name: status, exact: true }).getAttribute("aria-pressed");
  const saved = (count: number) => page.waitForFunction((n) => !document.body.innerText.includes("Salvando…") && n >= 0, count);
  const question = () => page.getByRole("dialog").getByText("Sair do checklist?");
  /** Conta nova, uma vistoria dela na empresa X e o endereço pedido aberto. */
  async function start(fields: Partial<Row> = {}, suffix = "/checklist") {
    const email = `conta${++accounts}@x.test`;
    const id = app.server.person(email, { X: "INSPECTOR", Y: "INSPECTOR" });
    const row = app.server.add("X", id, fields);
    await page.goto(`${app.origin}/vistorias/${row.id}${suffix}`);
    await signIn(page, email);
    return row;
  }
  async function open(fields?: Partial<Row>) {
    const row = await start(fields);
    await page.getByTestId("checklist-heading").waitFor({ timeout: 30_000 });
    await itemBox(A).waitFor();
    return row;
  }
  const answers = (row: Row) => app.server.checklist.filter((item) => item.inspection_id === row.id);
  /** Respostas gravadas direto no "banco" (outra operação, ou preparo do teste). */
  const preset = (row: Row, entries: Array<{ category: string; item_name: string; status: string; notes?: string | null }>) => {
    for (const entry of entries) {
      app.server.checklist.push({ tenant_id: app.server.tenants.X, inspection_id: row.id, notes: null, row_version: 1, updated_at: new Date().toISOString(), updated_by: "x", ...entry });
    }
  };

  it("do detalhe ao checklist e de volta: responde, salva no servidor e o resumo e as respostas voltam", async () => {
    const row = await start({ client_name: "Ana Sigilosa" }, "");
    await link("Preencher checklist").click({ timeout: 30_000 });
    await itemBox(A).waitFor();
    expect(await page.getByRole("listitem").count()).toBe(45);
    expect(await shows("0 de 45 itens avaliados")).toBe(true);

    await choose(A, "Aprovado");
    await choose(B, "Aprovado com Apontamentos");
    await itemBox(B).getByRole("button", { name: "Amassada", exact: true }).click();
    await saved(3);
    expect(await shows("2 de 45 itens avaliados")).toBe(true);
    expect(answers(row).map((item) => [item.item_name, item.status, item.notes, item.row_version])).toEqual([
      [A, "CONFORME", null, 1],
      [B, "NAO_CONFORME", "Amassada", 2],
    ]);
    expect(puts.map((body) => body.rowVersion)).toEqual([0, 0, 1]);

    await link("Voltar para a vistoria").click();
    expect(await shows("2 de 45 itens avaliados · 43 pendentes")).toBe(true);
    await link("Preencher checklist").click();
    await itemBox(A).waitFor();
    expect(await pressed(A, "Aprovado")).toBe("true");
    expect(await pressed(B, "Aprovado com Apontamentos")).toBe("true");
    expect(await itemBox(B).getByRole("button", { name: "Amassada", exact: true }).getAttribute("aria-pressed")).toBe("true");
    expect(row.row_version).toBe(1); // a vistoria não muda
  });

  it("concluir: aponta o que falta e só conclui com tudo avaliado e observação nos apontamentos", async () => {
    const email = `conta${++accounts}@x.test`;
    const id = app.server.person(email, { X: "INSPECTOR" });
    const row = app.server.add("X", id, {});
    // Todos os itens respondidos, menos A; B com apontamento sem observação.
    const list = await (async () => {
      await page.goto(`${app.origin}/vistorias/${row.id}/checklist`);
      await signIn(page, email);
      await itemBox(A).waitFor({ timeout: 30_000 });
      return page.getByRole("listitem").evaluateAll((items) => items.map((item) => item.querySelector("p")!.textContent!));
    })();
    const categories = await page.locator("section[aria-labelledby] h2").allInnerTexts();
    expect(categories).toHaveLength(8);
    expect(list).toHaveLength(45);

    await button("Concluir checklist").click();
    expect(await shows("Ainda não dá para concluir o checklist.")).toBe(true);
    expect(await shows("45 itens pendentes.")).toBe(true);
    // Com o filtro ligado, só o que falta aparece.
    expect(await page.getByRole("checkbox", { name: /Mostrar só pendências/ }).isChecked()).toBe(true);

    for (const name of list) {
      const box = itemBox(name);
      await box.getByRole("button", { name: name === B ? "Aprovado com Apontamentos" : "Aprovado", exact: true }).click();
    }
    await page.waitForFunction(() => !document.body.innerText.includes("Salvando…"));
    await button("Concluir checklist").click();
    expect(await shows("1 item com apontamento precisa de observação.")).toBe(true);
    await itemBox(B).getByRole("button", { name: "Soldada", exact: true }).click();
    await page.waitForFunction(() => !document.body.innerText.includes("Salvando…"));
    await button("Concluir checklist").click();
    expect(await shows("Checklist completo.")).toBe(true);
    expect(at()).toBe(`/vistorias/${row.id}`);
    expect(await shows("45 de 45 itens avaliados · checklist completo")).toBe(true);
    expect(answers(row)).toHaveLength(45);
  }, 120_000);

  it("409: outra operação respondeu o item; a tela mostra o valor atual e só a decisão envia", async () => {
    const row = await open();
    preset(row, [{ category: "ESTRUTURA", item_name: A, status: "NA", notes: "Outra pessoa" }]);
    await choose(A, "Aprovado");
    expect(await shows("Este item foi alterado em outro lugar")).toBe(true);
    expect(await shows("Valor atual: Não Avaliado — Outra pessoa.")).toBe(true);
    expect(answers(row)[0]).toMatchObject({ status: "NA", row_version: 1 });
    await page.waitForTimeout(500);
    expect(puts).toHaveLength(1);
    // Concluir não passa com o conflito aberto.
    await button("Concluir checklist").click();
    expect(await shows("Há respostas ainda não salvas.")).toBe(true);
    await button("Manter minha resposta").click();
    await page.waitForFunction(() => !document.body.innerText.includes("Este item foi alterado em outro lugar"));
    expect(puts.at(-1)).toMatchObject({ status: "CONFORME", rowVersion: 1 });
    expect(answers(row)[0]).toMatchObject({ status: "CONFORME", row_version: 2 });

    preset(row, [{ category: "ESTRUTURA", item_name: B, status: "CONFORME" }]);
    await choose(B, "Não Avaliado");
    await button("Usar a do servidor").click();
    expect(await pressed(B, "Aprovado")).toBe("true");
    expect(answers(row).find((item) => item.item_name === B)).toMatchObject({ status: "CONFORME", row_version: 1 });
  });

  it("falha ao salvar: a resposta fica, avisa, e tentar de novo salva", async () => {
    const row = await open();
    onSave = "offline";
    await choose(A, "Aprovado");
    expect(await shows("Não foi possível comunicar com o servidor.")).toBe(true);
    expect(await pressed(A, "Aprovado")).toBe("true");
    onSave = "continue";
    await itemBox(A).getByRole("button", { name: "Tentar de novo" }).click();
    await page.waitForFunction(() => !document.body.innerText.includes("Não foi possível comunicar"));
    expect(answers(row)[0]).toMatchObject({ status: "CONFORME", row_version: 1 });
  });

  it("observação não salva: recarregar avisa; sair pergunta enquanto salva; depois de salva, sair não pergunta", async () => {
    const row = await open();
    await choose(A, "Não Avaliado");
    await page.waitForFunction(() => !document.body.innerText.includes("Salvando…"));
    await itemBox(A).getByRole("button", { name: "Adicionar observação" }).click();
    // Digitando, com o foco no campo: nada foi enviado ainda.
    await itemBox(A).getByLabel("Observação").fill("Observação Sigilosa sem acesso");
    expect(await shows("Observação ainda não salva")).toBe(true);
    expect(puts).toHaveLength(1);
    const unload = page.waitForEvent("dialog");
    void page.reload().catch(() => undefined);
    const warning = await unload;
    expect(warning.type()).toBe("beforeunload");
    await warning.dismiss();
    expect(await itemBox(A).getByLabel("Observação").inputValue()).toBe("Observação Sigilosa sem acesso");

    // Sair tira o foco do campo, e isso salva a observação; enquanto salva, a saída pergunta.
    await link("Voltar para a vistoria").click();
    await question().waitFor();
    await button("Continuar no checklist").click();
    await question().waitFor({ state: "hidden" });
    expect(at()).toBe(`/vistorias/${row.id}/checklist`);
    await page.waitForFunction(() => !document.body.innerText.includes("Salvando…"));
    expect(answers(row)[0]).toMatchObject({ status: "NA", notes: "Observação Sigilosa sem acesso", row_version: 2 });
    await link("Voltar para a vistoria").click();
    expect(await shows("1 de 45 itens avaliados")).toBe(true);
  });

  it("vistoria arquivada: checklist só para consulta, sem concluir, e o detalhe oferece ver", async () => {
    const row = await start({ status: "ARCHIVED", status_before_archive: "DRAFT" }, "");
    preset(row, [{ category: "ESTRUTURA", item_name: A, status: "CONFORME" }]);
    await link("Ver checklist").click({ timeout: 30_000 });
    await itemBox(A).waitFor();
    expect(await shows("Somente para consulta: só rascunhos recebem respostas.")).toBe(true);
    expect(await itemBox(A).getByRole("button", { name: "Aprovado", exact: true }).isDisabled()).toBe(true);
    expect(await button("Concluir checklist").count()).toBe(0);
    expect(await pressed(A, "Aprovado")).toBe("true");
  });

  it("troca de empresa: o checklist da anterior não aparece; o endereço dela não abre", async () => {
    const row = await open();
    await choose(A, "Aprovado");
    await page.waitForFunction(() => !document.body.innerText.includes("Salvando…"));
    await link(/Trocar de empresa/).click();
    await page.locator("main ul button:enabled").first().click();
    await link(/Trocar de empresa/).waitFor({ timeout: 30_000 });
    await page.goto(`${app.origin}/vistorias/${row.id}/checklist`);
    expect(await shows("Vistoria não encontrada", 30_000)).toBe(true);
    expect(await page.getByRole("listitem").count()).toBe(0);
  });

  it("360 px: sem rolagem horizontal, e responde pelo celular", async () => {
    await page.setViewportSize({ width: 360, height: 740 });
    const row = await open();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await choose(A, "Aprovado com Apontamentos");
    await itemBox(A).getByRole("button", { name: "Trincada", exact: true }).click();
    await page.waitForFunction(() => !document.body.innerText.includes("Salvando…"));
    expect(answers(row)[0]).toMatchObject({ status: "NAO_CONFORME", notes: "Trincada" });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}, 120_000);
