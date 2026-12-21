// @vitest-environment node
import { randomUUID } from "node:crypto";
import type { BrowserContext, Page } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readBrowserStorage, signIn, startTorresBrowserApp, type TorresBrowserApp } from "../helpers/torres-browser-app";

/**
 * P1.6.4.4 — tela de edição de rascunho no Chrome, com o aplicativo e o servidor Torres REAIS sobre dados em memória
 * (torres-browser-app.ts). Só sob pedido: TORRES_BROWSER_TESTS=1.
 */

const V1 = "/api/v1/vistoria";
const PERSONAL = /Ana Sigilosa|Bia Reservada|123\.?456\.?789|98765|ana@sigilo|ABC1D23/i;
const FULL = {
  inspection_date: "2026-12-01",
  inspection_time: "09:30:00",
  location: "Pátio 2",
  client_name: "Ana Sigilosa",
  client_document: "12345678909",
  client_phone: "11987654321",
  client_email: "ana@sigilo.test",
  plate: "ABC1D23",
  chassis: "9BWZZZ377VT004251",
  renavam: "12345678901",
  brand: "Fiat",
  model: "Argo",
  version: "Drive",
  color: "Prata",
  fuel: "Flex",
  manufacture_year: 2024,
  model_year: 2025,
  mileage: 0,
  situation: "LEILAO",
};
type Server = TorresBrowserApp["server"];
type Row = ReturnType<Server["add"]>;

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("editar vistoria no Chrome", () => {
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
  /** O que fazer com o PATCH. Número: responde esse status. Padrão: seguir normalmente. */
  let onSave: "continue" | "offline" | "lose-response" | number | Promise<void>;
  let onTypes: "continue" | "fail";
  /** Segura a resposta do detalhe. */
  let holdDetail: Promise<void> | null;
  beforeEach(async () => {
    [problems, supabase, patches, onSave, onTypes, holdDetail] = [[], [], [], "continue", "continue", null];
    context = await app.browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo" });
    page = await context.newPage();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      const method = route.request().method();
      if (/supabase/i.test(url.href)) supabase.push(url.pathname);
      if (url.origin !== app.origin) return route.abort();
      if (url.pathname === `${V1}/inspection-types` && onTypes === "fail") return route.abort();
      if (url.pathname.startsWith(`${V1}/inspections/`)) {
        if (method === "GET" && holdDetail) {
          const response = await route.fetch();
          await holdDetail;
          return route.fulfill({ response }).catch(() => undefined);
        }
        if (method === "PATCH") {
          patches.push(route.request().postDataJSON() as Record<string, unknown>);
          if (onSave === "offline") return route.abort();
          if (typeof onSave === "number") return route.fulfill({ status: onSave, json: { error: { code: "X", message: "técnico", requestId: null } } });
          if (onSave !== "continue") {
            const response = await route.fetch(); // o servidor já gravou
            if (onSave === "lose-response") return route.abort();
            await onSave;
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
  const link = (name: string | RegExp) => page.getByRole("link", { name }).first();
  const at = () => new URL(page.url()).pathname;
  const field = (label: string) => page.getByLabel(label, { exact: true });
  const save = () => button("Salvar alterações").click();
  /** Voltou ao detalhe. */
  const inDetail = () => shows("Somente para consulta.");
  const question = () => page.getByRole("dialog").getByText("Descartar as alterações?");
  /** Desiste de sair e espera o diálogo fechar: até lá, ele disputa o foco com os campos. */
  const keepEditing = async () => {
    await question().waitFor({ timeout: 10_000 });
    await button("Continuar editando").click();
    await question().waitFor({ state: "hidden" });
  };
  const signOut = async () => {
    await button("Abrir menu da conta").filter({ visible: true }).first().click();
    await page.getByRole("menuitem", { name: /Sair/ }).click();
  };
  /** Conta nova, com uma vistoria dela na empresa X, no endereço pedido. */
  async function start(fields: Partial<Row> = FULL, suffix = "/editar") {
    const email = `conta${++accounts}@x.test`;
    const id = app.server.person(email, { X: "INSPECTOR", Y: "INSPECTOR" });
    const row = app.server.add("X", id, fields);
    await page.goto(`${app.origin}/vistorias/${row.id}${suffix}`);
    await signIn(page, email);
    return row;
  }
  async function open(fields?: Partial<Row>) {
    const row = await start(fields);
    await button("Salvar alterações").waitFor({ timeout: 30_000 });
    return row;
  }

  it("do detalhe à edição e de volta: campos preenchidos, só o alterado é enviado, detalhe e listagem atualizados", async () => {
    const row = await start({ ...FULL, inspection_type_id: app.server.activeType("X", "Tipo da X") }, "");
    await link("Editar vistoria").click({ timeout: 30_000 });
    await button("Salvar alterações").waitFor();
    await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('select[name="inspectionTypeId"]')!.selectedOptions[0]?.textContent === "Tipo da X");
    const values = await page
      .locator("form")
      .evaluate((form) => Object.fromEntries([...form.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")].map(({ name, value }) => [name, value])));
    expect(values).toEqual({
      inspectionTypeId: row.inspection_type_id,
      inspectionDate: "2026-12-01",
      inspectionTime: "09:30",
      location: "Pátio 2",
      clientName: "Ana Sigilosa",
      clientDocument: "12345678909",
      clientPhone: "11987654321",
      clientEmail: "ana@sigilo.test",
      plate: "ABC1D23",
      chassis: "9BWZZZ377VT004251",
      renavam: "12345678901",
      brand: "Fiat",
      model: "Argo",
      version: "Drive",
      color: "Prata",
      fuel: "Flex",
      manufactureYear: "2024",
      modelYear: "2025",
      mileage: "0",
      situation: "LEILAO",
    });
    await field("Nome").fill("Bia Reservada");
    await field("Local").fill("");
    await field("Hora").fill("10:45");
    await field("Quilometragem").fill("45.210");
    await field("Situação").selectOption("LOJA");
    await save();
    expect(await inDetail()).toBe(true);
    expect(at()).toBe(`/vistorias/${row.id}`);
    expect(await shows("Alterações salvas.")).toBe(true);
    const detail = await page.locator("main").innerText();
    for (const text of ["Bia Reservada", "10:45", "45.210 km", "Loja / revenda", "Fiat"]) expect(detail).toContain(text);
    expect(detail).not.toMatch(/Ana Sigilosa|Pátio 2/);
    expect(patches).toEqual([{ rowVersion: 1, clientName: "Bia Reservada", location: null, inspectionTime: "10:45", mileage: 45210, situation: "LOJA" }]);
    // Desarmada: nada pergunta ao seguir.
    await link("Voltar para Vistorias").click();
    expect(await shows("Bia Reservada")).toBe(true);

    // Nova edição: parte da versão salva, e a proteção volta a valer.
    await page.goBack();
    await link("Editar vistoria").click();
    await field("Cor").fill("Azul");
    await link("Cancelar").click();
    await keepEditing();
    await save();
    expect(await inDetail()).toBe(true);
    expect(patches[1]).toEqual({ rowVersion: 2, color: "Azul" });
  });

  it("sem alterações não envia nem pergunta ao sair; alterar de novo rearma; cada erro no seu campo", async () => {
    await open();
    await save();
    expect(await shows("Nenhuma alteração para salvar.")).toBe(true);
    // Só a escrita mudou: volta ao texto salvo.
    await field("Placa").fill("abc-1d23");
    await save();
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('input[name="plate"]')!.value === "ABC1D23");
    expect(await field("Situação").inputValue()).toBe("LEILAO");
    expect(patches).toEqual([]);

    await field("Placa").fill("AB%");
    await field("E-mail").fill("sem-arroba");
    await save();
    expect(await shows("Informe um e-mail válido.")).toBe(true);
    expect(await shows("Use só letras e números, até 10 caracteres.")).toBe(true);
    expect(await field("E-mail").evaluate((element) => element === document.activeElement)).toBe(true);
    await link("Voltar para a vistoria").click();
    await keepEditing();
    await field("E-mail").fill("ana@sigilo.test");
    await field("Placa").fill("ABC1D23");
    // Data pela metade não pode apagar a data salva em silêncio.
    await field("Data").focus();
    await page.keyboard.press("Delete");
    await save();
    expect(await shows("Complete o preenchimento ou apague.")).toBe(true);
    expect(patches).toEqual([]);
    // De volta aos valores salvos: não há o que descartar.
    await field("Data").fill("2026-12-01");
    await link("Cancelar").click();
    expect(await inDetail()).toBe(true);
  });

  it("409: avisa, mantém o que foi digitado, não reenvia nem troca a versão; a saída pergunta", async () => {
    const row = await open();
    await field("Nome").fill("Bia Reservada");
    Object.assign(row, { color: "Verde", row_version: 5 });
    await save();
    expect(await shows("A vistoria foi alterada em outro lugar")).toBe(true);
    expect(await button("Salvar alterações").isDisabled()).toBe(true);
    await field("Nome").press("Enter");
    // A volta da rede refaz consultas: nenhuma pode mexer no formulário.
    await context.setOffline(true);
    await context.setOffline(false);
    await page.waitForTimeout(500);
    expect(await field("Nome").inputValue()).toBe("Bia Reservada");
    expect(await field("Cor").inputValue()).toBe("Prata");
    expect(patches).toEqual([{ rowVersion: 1, clientName: "Bia Reservada" }]);
    expect(row).toMatchObject({ client_name: "Ana Sigilosa", row_version: 5 });
    await button("Ver a versão atual").click();
    await question().waitFor();
    await button("Descartar").click();
    expect(await shows("Verde")).toBe(true);
  });

  it("falhas: sem rede, 5xx, 4xx e resposta perdida mantêm os dados e deixam tentar de novo", async () => {
    const row = await open();
    await field("Modelo").fill("Pulse");
    const failures = [
      ["offline", "Não foi possível comunicar com o servidor."],
      [500, "O servidor não confirmou a operação."],
      [503, "Serviço temporariamente indisponível."],
      [403, "Seu acesso não permite editar esta vistoria."],
      [429, "Muitas requisições."],
    ] as const;
    for (const [failure, text] of failures) {
      onSave = failure;
      await save();
      expect(await shows(text), text).toBe(true);
      expect(await page.locator("main").innerText()).not.toMatch(/técnico|criad|criar/i);
      expect(await field("Modelo").inputValue()).toBe("Pulse");
      expect(await field("Nome").inputValue()).toBe("Ana Sigilosa");
    }
    onSave = "lose-response";
    await save();
    expect(await shows("Não foi possível comunicar com o servidor.")).toBe(true);
    expect(row).toMatchObject({ model: "Pulse", row_version: 2 });
    onSave = "continue";
    await save();
    expect(await shows("pode ser a sua tentativa anterior")).toBe(true);
    expect(row.row_version).toBe(2);
    expect(patches.every((patch) => patch.rowVersion === 1)).toBe(true);
  });

  it("tipo inativo: visível e preservado, também com o catálogo fora do ar", async () => {
    const inactive = randomUUID();
    app.server.activeType("X", "Tipo da lista");
    onTypes = "fail";
    const row = await open({ ...FULL, inspection_type_id: inactive });
    const type = field("Tipo de vistoria");
    const chosen = () => type.evaluate((element) => [(element as HTMLSelectElement).value, (element as HTMLSelectElement).selectedOptions[0]?.textContent]);
    expect(await shows("Carregar tipos de novo")).toBe(true);
    expect(await chosen()).toEqual([inactive, "Tipo atual (nome indisponível)"]);
    onTypes = "continue";
    await button("Carregar tipos de novo").click();
    await type.locator("option", { hasText: "Tipo da lista" }).first().waitFor({ state: "attached" });
    expect(await chosen()).toEqual([inactive, "Tipo atual (não está mais ativo)"]);
    await type.focus();
    await field("Cor").fill("Azul");
    await save();
    expect(await inDetail()).toBe(true);
    expect(patches).toEqual([{ rowVersion: 1, color: "Azul" }]);
    expect(row.inspection_type_id).toBe(inactive);
  });

  it("tipo recusado (422): volta o tipo que a vistoria já tem, sem perder o resto", async () => {
    const current = randomUUID();
    // Fora do servidor desta empresa: a troca para ele é recusada de verdade.
    const gone = { id: app.server.activeType("Y", "Tipo retirado"), name: "Tipo retirado", price: "1.00", sortOrder: 0 };
    let items = [gone];
    await context.route(`**${V1}/inspection-types*`, (route) => route.fulfill({ json: { items, page: { limit: 100, offset: 0, total: items.length } } }));
    await open({ ...FULL, inspection_type_id: current });
    await field("Modelo").fill("Pulse");
    await field("Tipo de vistoria").selectOption({ label: gone.name });
    items = [];
    await save();
    expect(await shows("O tipo escolhido não está mais disponível.")).toBe(true);
    expect(await shows("Você pode manter o tipo atual.")).toBe(true);
    expect(await field("Tipo de vistoria").inputValue()).toBe(current);
    expect(await field("Modelo").inputValue()).toBe("Pulse");
    await save();
    expect(await inDetail()).toBe(true);
    expect(patches).toEqual([
      { rowVersion: 1, model: "Pulse", inspectionTypeId: gone.id },
      { rowVersion: 1, model: "Pulse" },
    ]);
  });

  it("descarte: pergunta ao cancelar, voltar, trocar de empresa, recarregar e sair", async () => {
    const row = await start(FULL, "");
    await link("Editar vistoria").click({ timeout: 30_000 });
    await field("Nome").fill("Bia Reservada");
    const stay = async () => {
      await keepEditing();
      expect(at()).toBe(`/vistorias/${row.id}/editar`);
      expect(await field("Nome").inputValue()).toBe("Bia Reservada");
    };
    await link("Cancelar").click();
    await stay();
    await link("Voltar para a vistoria").click();
    await stay();
    await page.goBack();
    await stay();
    await link(/Trocar de empresa/).click();
    await stay();
    const unload = page.waitForEvent("dialog");
    void page.reload().catch(() => undefined);
    const warning = await unload;
    expect(warning.type()).toBe("beforeunload");
    await warning.dismiss();
    await signOut();
    await stay();
    await link("Cancelar").click();
    await question().waitFor();
    await button("Descartar").click();
    expect(await inDetail()).toBe(true);
    expect(await page.locator("main").innerText()).toContain("Ana Sigilosa");
    expect(patches).toEqual([]);
  });

  it("clique duplo: um só pedido, com os campos travados", async () => {
    let release!: () => void;
    onSave = new Promise((resolve) => (release = resolve));
    await open();
    await field("Cor").fill("Azul");
    await button("Salvar alterações").dblclick();
    expect(await button("Salvando…").isDisabled()).toBe(true);
    expect(await field("Cor").isDisabled()).toBe(true);
    release();
    expect(await inDetail()).toBe(true);
    expect(patches).toHaveLength(1);
  });

  it.each(["troca de empresa", "logout"])("%s durante o salvamento: a tela nova não mostra nada da vistoria", async (change) => {
    let release!: () => void;
    onSave = new Promise((resolve) => (release = resolve));
    await open();
    await field("Nome").fill("Bia Reservada");
    await save();
    await button("Salvando…").waitFor();
    if (change === "logout") await signOut();
    else await link(/Trocar de empresa/).click();
    expect(await shows("As alterações estão sendo salvas. Se você sair agora")).toBe(true);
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
    expect(await page.locator("body").innerText()).not.toMatch(/Bia Reservada|Ana Sigilosa|Alterações salvas/);
  });

  it("troca de empresa durante o carregamento: a edição não abre com dados da anterior", async () => {
    let release!: () => void;
    holdDetail = new Promise((resolve) => (release = resolve));
    const row = await start();
    expect(await shows("Carregando vistoria…", 30_000)).toBe(true);
    await link(/Trocar de empresa/).click();
    await page.locator("main ul button:enabled").first().click();
    await link(/Trocar de empresa/).waitFor();
    holdDetail = null;
    release();
    await page.waitForTimeout(500);
    expect(await page.locator("body").innerText()).not.toMatch(PERSONAL);
    // O endereço da vistoria da outra empresa, digitado: não existe aqui.
    await page.goto(`${app.origin}/vistorias/${row.id}/editar`);
    expect(await shows("Vistoria não encontrada", 30_000)).toBe(true);
    expect(await page.locator("form").count()).toBe(0);
  });

  it.each(["ARCHIVED", "COMPLETED"])("%s: sem ação de editar no detalhe, e o endereço não abre o formulário", async (status) => {
    const row = await start({ ...FULL, status }, "");
    await page.getByTestId("vistoria-heading").waitFor({ timeout: 30_000 });
    expect(await page.getByRole("link", { name: "Editar vistoria" }).count()).toBe(0);
    await page.goto(`${app.origin}/vistorias/${row.id}/editar`);
    expect(await shows("Só vistorias em rascunho podem ser editadas.", 30_000)).toBe(true);
    expect(await page.locator("form").count()).toBe(0);
  });

  it("360 px: sem rolagem horizontal, e salva pelo celular", async () => {
    await page.setViewportSize({ width: 360, height: 740 });
    await open();
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    expect(await fits()).toBe(true);
    await field("Cor").fill("Azul");
    await save();
    expect(await inDetail()).toBe(true);
    expect(await fits()).toBe(true);
  });
}, 90_000);
