// @vitest-environment node
import { createHash, randomUUID } from "node:crypto";
import type { Browser, BrowserContext, Page } from "playwright";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { readBrowserStorage, signIn, startTorresBrowserApp, type TorresBrowserApp } from "../helpers/torres-browser-app";

/**
 * P1.6.7 — fotos da vistoria no Chrome: aplicativo REAL (Vite em memória, `envDir` vazio: nenhum .env é lido),
 * servidor Torres REAL sobre dados em memória e armazenamento em memória no lugar do R2. Sem PostgreSQL, sem R2 e
 * sem rede externa. Exercita o caminho real do navegador: compressão, envio por XMLHttpRequest com progresso e
 * exibição por `blob:`.
 *
 * Só sob pedido, porque exige o Google Chrome instalado: TORRES_BROWSER_TESTS=1.
 */

const FRENTE = "Frente inteira";
const LATERAL = "Lateral esquerda";
const AVARIA = "Registro de avaria";

describe.skipIf(process.env.TORRES_BROWSER_TESTS !== "1")("fotos da vistoria no Chrome", () => {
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
  let uploads: string[];
  beforeEach(async () => {
    [problems, external, uploads] = [[], [], []];
    context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "pt-BR", timezoneId: "America/Sao_Paulo" });
    page = await context.newPage();
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url());
      if (url.protocol === "blob:" || url.protocol === "data:") return route.continue();
      if (url.origin !== origin) {
        external.push(url.host);
        return route.abort();
      }
      if (/\/photos$/.test(url.pathname) && route.request().method() === "POST") uploads.push(route.request().postData() ?? "");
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
    // Nada das fotos fica no aparelho: nem conteúdo, nem chave do objeto.
    expect(stored).not.toMatch(/UklGR|data:image|tenants\/|photos\//);
    expect(external.filter((host) => /r2|cloudflarestorage|supabase/i.test(host))).toEqual([]);
    expect(problems).toEqual([]);
    for (const body of uploads) expect(Object.keys(JSON.parse(body) as object).sort()).toEqual(["category", "data", "mimeType"]);
  });

  const shows = (text: string | RegExp, timeout = 15_000) =>
    page.getByText(text).filter({ visible: true }).first().waitFor({ timeout }).then(
      () => true,
      () => false,
    );
  const button = (name: string | RegExp) => page.getByRole("button", { name, exact: typeof name === "string" });
  const category = (key: string) => page.locator(`li[data-photo-category="${key}"]`);
  const fileInput = (key: string) => category(key).locator('input[type="file"]');
  const png = (width = 900, height = 600, shade = "#3a6ea5") => sharp({ create: { width, height, channels: 3, background: shade } }).png().toBuffer();
  const pick = async (key: string, shade?: string) => fileInput(key).setInputFiles({ name: "foto.png", mimeType: "image/png", buffer: await png(900, 600, shade) });
  /** A miniatura armazenada apareceu, decodificada, e vem de `blob:` (nunca de URL externa). */
  const thumbLoaded = (label: string) =>
    page
      .getByRole("img", { name: label, exact: true })
      .first()
      .evaluate(async (element) => {
        const image = element as HTMLImageElement;
        for (let i = 0; i < 50 && !(image.complete && image.naturalWidth > 0); i += 1) await new Promise((resolve) => setTimeout(resolve, 100));
        return { loaded: image.naturalWidth > 0, blob: image.src.startsWith("blob:") };
      });

  /** Conta nova com uma vistoria (rascunho, por padrão), já na tela de fotos. */
  async function open(fields: Record<string, unknown> = {}, roles: Parameters<typeof server.person>[1] = { X: "INSPECTOR" }) {
    const email = `fotos${++accounts}@x.test`;
    const id = server.person(email, roles);
    const inspection = server.add("X", id, { client_name: "Cliente Fictício", ...fields });
    await page.goto(`${origin}/vistorias/${inspection.id}`);
    await signIn(page, email);
    await page.getByTestId("vistoria-heading").waitFor({ timeout: 30_000 });
    return { id, inspection };
  }
  /** Foto já armazenada (como se enviada antes), direto no banco e no armazenamento em memória. */
  async function seedPhoto(tenant: "X" | "Y", inspectionId: string, accountId: string, key = "EXT_FRENTE_COMPLETA") {
    const id = randomUUID();
    const body = await sharp({ create: { width: 30, height: 20, channels: 3, background: "#884422" } }).webp().toBuffer();
    const objectKey = `tenants/${server.tenants[tenant]}/inspections/${inspectionId}/photos/${id}`;
    const now = new Date().toISOString();
    server.photos.push({
      id, tenant_id: server.tenants[tenant], inspection_id: inspectionId, category: key, object_key: objectKey, mime_type: "image/webp", size_bytes: body.length,
      width: 30, height: 20, sha256: createHash("sha256").update(body).digest("hex"), created_by_account_id: accountId, created_at: now, stored_at: now,
      deleted_at: null, deleted_by_account_id: null, purged_at: null,
    });
    server.photoStorage.objects.set(objectKey, { body, contentType: "image/webp" });
    return id;
  }

  it("do detalhe à tela de fotos: envia (comprimida, com progresso), mostra, atualiza o resumo e remove com confirmação", async () => {
    const { inspection } = await open();
    expect(await shows(/0 de \d+ fotos obrigatórias · 0 fotos no total/)).toBe(true);
    await page.getByRole("link", { name: "Tirar e enviar fotos" }).click();
    await page.getByTestId("fotos-vistoria-heading").waitFor();
    expect(await shows(`Fotos da vistoria nº ${inspection.number}`)).toBe(true);

    // Progresso: o armazenamento segura o arquivo; a tela mostra o envio em andamento.
    const hold = server.photoStorage.holdNext("put");
    await pick("EXT_FRENTE_COMPLETA");
    await hold.reached;
    await page.getByRole("progressbar", { name: `Enviando foto: ${FRENTE}` }).waitFor();
    expect(await page.getByRole("img", { name: `Prévia: ${FRENTE}` }).count()).toBe(1);
    hold.release();
    expect(await thumbLoaded(FRENTE)).toEqual({ loaded: true, blob: true });
    expect(await shows(/1 de \d+ fotos obrigatórias · 1 foto no total/)).toBe(true);
    expect(await category("EXT_FRENTE_COMPLETA").getByRole("button", { name: "Adicionar foto" }).count()).toBe(0);

    // O que chegou ao armazenamento: WebP recodificado pelo frontend, até 1920 px, na chave da empresa e da vistoria.
    const [row] = server.photos.filter((photo) => photo.inspection_id === inspection.id);
    expect(row).toMatchObject({ mime_type: "image/webp", width: 900, height: 600, category: "EXT_FRENTE_COMPLETA", deleted_at: null });
    expect(row!.object_key.startsWith(`tenants/${server.tenants.X}/inspections/${inspection.id}/photos/`)).toBe(true);
    expect(server.photoStorage.objects.get(row!.object_key)!.body.subarray(8, 12).toString("latin1")).toBe("WEBP");

    // Várias na categoria de avarias.
    await pick("AVARIA", "#aa0000");
    expect(await thumbLoaded(`${AVARIA} — foto 1`)).toEqual({ loaded: true, blob: true });
    await pick("AVARIA", "#00aa00");
    expect(await thumbLoaded(`${AVARIA} — foto 2`)).toEqual({ loaded: true, blob: true });
    expect(await shows(/· 3 fotos no total/)).toBe(true);

    // Remoção pergunta; manter não remove; confirmar remove do banco e do armazenamento.
    await button(`Remover foto: ${FRENTE}`).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("Remover esta foto?").waitFor();
    await dialog.getByRole("button", { name: "Manter foto" }).click();
    await dialog.waitFor({ state: "hidden" });
    expect(row!.deleted_at).toBeNull();
    await button(`Remover foto: ${FRENTE}`).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remover foto" }).click();
    expect(await shows("Foto removida.")).toBe(true);
    await category("EXT_FRENTE_COMPLETA").getByRole("button", { name: "Adicionar foto" }).waitFor();
    expect(row!.deleted_at).not.toBeNull();
    expect(server.photoStorage.objects.has(row!.object_key)).toBe(false);
    expect(await shows(/0 de \d+ fotos obrigatórias · 2 fotos no total/)).toBe(true);

    await page.getByRole("link", { name: "Voltar para a vistoria" }).click();
    expect(await shows(/0 de \d+ fotos obrigatórias · 2 fotos no total/)).toBe(true);
  });

  it("falha do armazenamento: mensagem, nova tentativa e sucesso; sair durante o envio pergunta antes", async () => {
    const { inspection } = await open();
    await page.goto(`${origin}/vistorias/${inspection.id}/fotos`);
    await page.getByTestId("fotos-vistoria-heading").waitFor({ timeout: 30_000 });

    server.photoStorage.failNext("put", "unavailable");
    await pick("EXT_LATERAL_ESQ");
    expect(await shows("O armazenamento de fotos está indisponível. Tente novamente em instantes.")).toBe(true);
    expect(server.photos.filter((photo) => photo.inspection_id === inspection.id && photo.deleted_at === null)).toEqual([]);
    await button(`Tentar de novo: ${LATERAL}`).click();
    expect(await thumbLoaded(LATERAL)).toEqual({ loaded: true, blob: true });

    const hold = server.photoStorage.holdNext("put");
    await pick("DOC_VEICULO");
    await hold.reached;
    await page.getByRole("link", { name: "Voltar para a vistoria" }).click();
    const question = page.getByRole("dialog").getByText("Interromper o envio das fotos?");
    await question.waitFor();
    await button("Continuar enviando").click();
    await question.waitFor({ state: "hidden" });
    hold.release();
    expect(await thumbLoaded("Documento do veículo")).toEqual({ loaded: true, blob: true });
    expect(new URL(page.url()).pathname).toBe(`/vistorias/${inspection.id}/fotos`);
  });

  it("vistoria arquivada: só consulta (sem enviar nem remover); a foto existente aparece", async () => {
    const email = `fotos${++accounts}@x.test`;
    const id = server.person(email, { X: "INSPECTOR" });
    const inspection = server.add("X", id, { status: "ARCHIVED", status_before_archive: "DRAFT" });
    await seedPhoto("X", inspection.id, id);
    await page.goto(`${origin}/vistorias/${inspection.id}/fotos`);
    await signIn(page, email);
    await page.getByTestId("fotos-vistoria-heading").waitFor({ timeout: 30_000 });
    expect(await shows("Somente para consulta: só rascunhos recebem fotos.")).toBe(true);
    expect(await thumbLoaded(FRENTE)).toEqual({ loaded: true, blob: true });
    expect(await page.getByRole("button", { name: /Adicionar foto|Remover foto/ }).count()).toBe(0);
    expect(await page.locator('input[type="file"]').count()).toBe(0);
  });

  it("isolamento: fotos de outra empresa ou de outro vistoriador não abrem nem são baixadas", async () => {
    const owner = server.person(`dono${++accounts}@y.test`, { Y: "SUPER_ADMIN" });
    const ofY = server.add("Y", owner, {});
    const seeded = [await seedPhoto("Y", ofY.id, owner)];
    const { id } = await open({}, { X: "INSPECTOR", Y: "INSPECTOR" });
    const colleague = server.person(`colega${accounts}@x.test`, { X: "INSPECTOR" });
    const ofColleague = server.add("X", colleague, {});
    seeded.push(await seedPhoto("X", ofColleague.id, colleague));

    const reads = () => server.photoStorage.calls.filter((call) => call.op === "get").length;
    const before = reads();
    for (const target of [ofY.id, ofColleague.id]) {
      await page.goto(`${origin}/vistorias/${target}/fotos`);
      expect(await shows("Vistoria não encontrada", 30_000)).toBe(true);
      expect(await page.locator('main img[src^="blob:"]').count()).toBe(0);
    }
    expect(server.photos.filter((photo) => seeded.includes(photo.id)).map((photo) => photo.deleted_at)).toEqual([null, null]);
    // Nenhum arquivo foi pedido: a tela não chega a listar.
    expect(reads()).toBe(before);
    expect(id).toBeTruthy();
  });

  it("360 px: sem rolagem horizontal, e envia pelo celular", async () => {
    await page.setViewportSize({ width: 360, height: 740 });
    const { inspection } = await open();
    await page.goto(`${origin}/vistorias/${inspection.id}/fotos`);
    await page.getByTestId("fotos-vistoria-heading").waitFor({ timeout: 30_000 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await pick("EXT_FRENTE_COMPLETA");
    expect(await thumbLoaded(FRENTE)).toEqual({ loaded: true, blob: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}, 120_000);
