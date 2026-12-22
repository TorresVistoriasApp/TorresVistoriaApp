// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PDFDocument } from "pdf-lib";
import type { Browser, BrowserContext, Page } from "playwright";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readBrowserStorage, signIn, startTorresBrowserApp, type TorresBrowserApp } from "../helpers/torres-browser-app";

/**
 * P1.6.9 — relatório em PDF no Chrome: aplicativo REAL (Vite em memória, `envDir` vazio: nenhum .env é lido),
 * servidor Torres REAL sobre dados em memória e armazenamento em memória no lugar do R2. O PDF é gerado pela API
 * (pdfmake no servidor) e baixado pelo navegador. Sem PostgreSQL, sem R2 e sem rede externa.
 *
 * Só sob pedido, porque exige o Google Chrome instalado: TORRES_BROWSER_TESTS=1.
 */

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("relatório da vistoria em PDF no Chrome", () => {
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
  let reports: number;
  beforeEach(async () => {
    [problems, external, reports] = [[], [], 0];
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo", acceptDownloads: true });
    page = await context.newPage();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.protocol === "blob:" || url.protocol === "data:") return route.continue();
      if (url.origin !== origin) {
        external.push(url.host);
        return route.abort();
      }
      if (/\/report$/.test(url.pathname)) reports += 1;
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
    // O PDF não fica guardado no aparelho (nem conteúdo, nem chave de foto).
    expect(stored).not.toMatch(/%PDF|JVBERi|tenants\/|photos\//);
    // Nada vai ao armazenamento nem ao Supabase pelo navegador (as fontes do aplicativo são anteriores e não contam).
    expect(external.filter((host) => /r2|cloudflarestorage|supabase/i.test(host))).toEqual([]);
    expect(problems).toEqual([]);
  });

  async function open(fields: Record<string, unknown> = {}) {
    const email = `relatorio${++accounts}@x.test`;
    const id = server.person(email, { X: "INSPECTOR" });
    const inspection = server.add("X", id, { client_name: "Cliente Fictício do Relatório", plate: "REL1A23", ...fields });
    await page.goto(`${origin}/vistorias/${inspection.id}`);
    await signIn(page, email);
    await page.getByTestId("vistoria-heading").waitFor({ timeout: 30_000 });
    return { id, inspection };
  }
  async function seedPhoto(inspectionId: string, accountId: string, key: string) {
    const id = randomUUID();
    const body = await sharp({ create: { width: 64, height: 48, channels: 3, background: "#884422" } }).webp().toBuffer();
    const objectKey = `tenants/${server.tenants.X}/inspections/${inspectionId}/photos/${id}`;
    const now = new Date().toISOString();
    server.photos.push({
      id, tenant_id: server.tenants.X, inspection_id: inspectionId, category: key, object_key: objectKey, mime_type: "image/webp", size_bytes: body.length,
      width: 64, height: 48, sha256: createHash("sha256").update(body).digest("hex"), created_by_account_id: accountId, created_at: now, stored_at: now,
      deleted_at: null, deleted_by_account_id: null, purged_at: null,
    });
    server.photoStorage.objects.set(objectKey, { body, contentType: "image/webp" });
  }
  const button = (name: string) => page.getByRole("button", { name, exact: true });

  it("baixa o PDF gerado pela API a partir do detalhe: nome pelo número, PDF válido com as fotos; só gera ao clicar", async () => {
    const { id, inspection } = await open();
    await seedPhoto(inspection.id, id, "DOC_VEICULO");
    await seedPhoto(inspection.id, id, "AVARIA");
    await page.getByRole("heading", { name: "Relatório" }).waitFor();
    expect(reports).toBe(0);

    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), button("Baixar relatório (PDF)").click()]);
    expect(download.suggestedFilename()).toBe(`relatorio-vistoria-${inspection.number}.pdf`);
    const pdf = await readFile((await download.path())!);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect((await PDFDocument.load(pdf)).getTitle()).toBe(`Relatório de vistoria nº ${inspection.number}`);
    expect(pdf.toString("latin1").match(/\/Subtype \/Image/g)).toHaveLength(2);
    await page.getByText("Relatório gerado. O download foi iniciado.").waitFor();
    expect(reports).toBe(1);
  });

  it("falha ao gerar: mensagem sem detalhes e nova tentativa; depois baixa normalmente (tela estreita)", async () => {
    await page.setViewportSize({ width: 360, height: 780 });
    const { inspection } = await open();
    await page.getByRole("heading", { name: "Relatório" }).waitFor();
    server.state.failing = true;
    await button("Baixar relatório (PDF)").click();
    await page.getByRole("alert").filter({ hasText: "Não foi possível gerar o relatório. Tente novamente." }).waitFor();
    server.state.failing = false;
    const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), button("Tentar de novo").click()]);
    expect(download.suggestedFilename()).toBe(`relatorio-vistoria-${inspection.number}.pdf`);
    // Na tela estreita, o botão cabe sem rolagem horizontal.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}, 120_000);
