// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PDFDocument } from "pdf-lib";
import type { Browser, BrowserContext, Page } from "playwright";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CHECKLIST_CATALOG } from "../../server/src/modules/vistoria/checklist/checklist-catalog.ts";
import { readBrowserStorage, signIn, startTorresBrowserApp, type TorresBrowserApp } from "../helpers/torres-browser-app";

/**
 * P1.6.10 — laudo e conclusão no Chrome: aplicativo REAL (Vite em memória, `envDir` vazio: nenhum .env é lido),
 * servidor Torres REAL sobre dados em memória e armazenamento em memória no lugar do R2. Sem PostgreSQL, sem R2 e
 * sem rede externa.
 *
 * Só sob pedido, porque exige o Google Chrome instalado: TORRES_BROWSER_TESTS=1.
 */

const NOTES = "Veículo sem avarias estruturais; pintura original em todo o conjunto.";

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("laudo e conclusão da vistoria no Chrome", () => {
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
  let external: string[];
  beforeEach(async () => {
    [problems, external] = [[], []];
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo", acceptDownloads: true });
    page = await context.newPage();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.protocol === "blob:" || url.protocol === "data:") return route.continue();
      if (url.origin !== origin) {
        external.push(url.host);
        return route.abort();
      }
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
    // Nada do laudo fica no aparelho (nem PDF, nem chave, nem código de verificação).
    expect(stored).not.toMatch(/%PDF|JVBERi|tenants\/|laudos\/|TV-[A-Z0-9]{4}-/);
    expect(external.filter((host) => /r2|cloudflarestorage|supabase/i.test(host))).toEqual([]);
    expect(problems).toEqual([]);
  });

  /** Conta nova com uma vistoria em rascunho; `complete`: campos, checklist inteiro e uma foto. */
  async function open(complete = true) {
    const email = `laudo${++accounts}@x.test`;
    const accountId = server.person(email, { X: "INSPECTOR" });
    const type = server.activeType("X", "Vistoria Cautelar");
    const inspection = server.add("X", accountId, {
      client_name: "Cliente Fictício do Laudo",
      inspection_type_id: type,
      ...(complete ? { inspection_date: "2026-12-20", plate: "LAU1D23", chassis: "9BWZZZ377VT004251", brand: "Fiat", model: "Uno", situation: "PARTICULAR" } : {}),
    } as never);
    if (complete) {
      for (const category of CHECKLIST_CATALOG) {
        for (const item of category.items) {
          server.checklist.push({ tenant_id: server.tenants.X, inspection_id: inspection.id, category: category.key, item_name: item.name, status: "CONFORME", notes: null, row_version: 1, updated_at: new Date().toISOString(), updated_by: accountId });
        }
      }
      const body = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#225577" } }).webp().toBuffer();
      const id = randomUUID();
      const objectKey = `tenants/${server.tenants.X}/inspections/${inspection.id}/photos/${id}`;
      const now = new Date().toISOString();
      server.photos.push({
        id, tenant_id: server.tenants.X, inspection_id: inspection.id, category: "DOC_VEICULO", object_key: objectKey, mime_type: "image/webp", size_bytes: body.length,
        width: 64, height: 48, sha256: createHash("sha256").update(body).digest("hex"), created_by_account_id: accountId, created_at: now, stored_at: now,
        deleted_at: null, deleted_by_account_id: null, purged_at: null,
      });
      server.photoStorage.objects.set(objectKey, { body, contentType: "image/webp" });
    }
    await page.goto(`${origin}/vistorias/${inspection.id}`);
    await signIn(page, email);
    await page.getByTestId("vistoria-heading").waitFor({ timeout: 30_000 });
    return inspection;
  }
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const requirements = () => page.getByRole("list", { name: "Pendências para concluir" });

  it("do detalhe ao laudo: avalia, salva, conclui com confirmação, baixa o PDF e a vistoria deixa de ser editável", async () => {
    const inspection = await open();
    await page.getByRole("link", { name: "Avaliar e concluir" }).click();
    await page.getByTestId("laudo-vistoria-heading").waitFor();
    expect(await requirements().locator("li").allTextContents()).toEqual(["Selecione o parecer técnico.", "Descreva as observações técnicas (mínimo 10 caracteres)."]);
    expect(await button("Concluir vistoria e emitir laudo").isDisabled()).toBe(true);

    await page.getByLabel("Parecer técnico").selectOption("APROVADO_COM_OBSERVACOES");
    await page.getByLabel("Observações técnicas").fill(NOTES);
    await page.getByText("Salve a avaliação técnica antes de concluir.").waitFor();
    await button("Salvar avaliação técnica").click();
    await page.getByText("Tudo pronto: dados, checklist, fotos e avaliação técnica.").waitFor();
    expect(server.assessments.find((entry) => entry.inspection_id === inspection.id)).toMatchObject({ opinion: "APROVADO_COM_OBSERVACOES", technical_notes: NOTES });

    await button("Concluir vistoria e emitir laudo").click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("Concluir a vistoria?").waitFor();
    await dialog.getByRole("button", { name: "Concluir e emitir laudo" }).click();
    await page.getByRole("heading", { name: "Laudo emitido" }).waitFor({ timeout: 30_000 });
    const [laudo] = server.laudos.filter((entry) => entry.inspection_id === inspection.id);
    expect(inspection.status).toBe("COMPLETED");
    await page.getByText(laudo!.laudo_number as string, { exact: true }).waitFor();
    await page.getByText(laudo!.verification_code as string, { exact: true }).waitFor();
    // Somente consulta depois da conclusão.
    expect(await page.getByLabel("Parecer técnico").count()).toBe(0);
    await page.getByText("Aprovado com observações").waitFor();

    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), button("Baixar laudo (PDF)").click()]);
    expect(download.suggestedFilename()).toBe(`laudo-vistoria-${inspection.number}.pdf`);
    const pdf = await readFile((await download.path())!);
    expect((await PDFDocument.load(pdf)).getTitle()).toBe(`Laudo de vistoria nº ${inspection.number}`);
    expect(createHash("sha256").update(pdf).digest("hex")).toBe(laudo!.sha256);

    await page.getByRole("link", { name: "Voltar para a vistoria" }).click();
    await page.getByText(`Laudo nº ${laudo!.laudo_number as string} emitido em`, { exact: false }).waitFor();
    await page.goto(`${origin}/vistorias/${inspection.id}/editar`);
    await page.getByText("Só vistorias em rascunho podem ser editadas.").waitFor();
  });

  it("pendências levam às telas certas e bloqueiam a conclusão (tela estreita)", async () => {
    await page.setViewportSize({ width: 360, height: 780 });
    const inspection = await open(false);
    await page.goto(`${origin}/vistorias/${inspection.id}/laudo`);
    await page.getByTestId("laudo-vistoria-heading").waitFor({ timeout: 30_000 });
    const items = requirements().locator("li");
    expect(await items.count()).toBe(5);
    await requirements().locator('li[data-requirement="FIELDS_MISSING"]').getByRole("link", { name: "Editar dados" }).waitFor();
    await requirements().locator('li[data-requirement="CHECKLIST_PENDING"]').getByRole("link", { name: "Abrir checklist" }).waitFor();
    await requirements().locator('li[data-requirement="PHOTOS_MISSING"]').getByRole("link", { name: "Abrir fotos" }).waitFor();
    expect(await button("Concluir vistoria e emitir laudo").isDisabled()).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await requirements().getByRole("link", { name: "Abrir fotos" }).click();
    await page.getByTestId("fotos-vistoria-heading").waitFor();
  });

  it("falha do armazenamento na conclusão: mensagem, nada concluído; nova tentativa conclui", async () => {
    const inspection = await open();
    await page.goto(`${origin}/vistorias/${inspection.id}/laudo`);
    await page.getByTestId("laudo-vistoria-heading").waitFor({ timeout: 30_000 });
    await page.getByLabel("Parecer técnico").selectOption("REPROVADO");
    await page.getByLabel("Observações técnicas").fill(NOTES);
    await button("Salvar avaliação técnica").click();
    await page.getByText("Tudo pronto: dados, checklist, fotos e avaliação técnica.").waitFor();

    server.photoStorage.failNext("put", "unavailable");
    await button("Concluir vistoria e emitir laudo").click();
    await page.getByRole("dialog").getByRole("button", { name: "Concluir e emitir laudo" }).click();
    await page.getByRole("alert").filter({ hasText: "O armazenamento do laudo está indisponível. Nada foi concluído" }).waitFor({ timeout: 30_000 });
    expect([inspection.status, server.laudos.filter((entry) => entry.inspection_id === inspection.id).length]).toEqual(["DRAFT", 0]);

    await button("Concluir vistoria e emitir laudo").click();
    await page.getByRole("dialog").getByRole("button", { name: "Concluir e emitir laudo" }).click();
    await page.getByRole("heading", { name: "Laudo emitido" }).waitFor({ timeout: 30_000 });
    expect(inspection.status).toBe("COMPLETED");
  });
}, 120_000);
