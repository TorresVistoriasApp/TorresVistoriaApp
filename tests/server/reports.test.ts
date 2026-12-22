import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { INSPECTION_PHOTOS_URL } from "../../server/src/modules/vistoria/photos/photos.routes.ts";
import { INSPECTION_REPORT_URL } from "../../server/src/modules/vistoria/reports/report.routes.ts";
import { renderReportPdf } from "../../server/src/modules/vistoria/reports/report-renderer.ts";
import { createInspectionsServer } from "../helpers/torres-inspections-server.ts";

/**
 * P1.6.9 — relatório em PDF pela API, SEM banco nem R2 reais: aplicação real (`buildApp`: sessão, política,
 * validação, serviço, repositórios e impressão com o pdfmake), banco em memória que interpreta o SQL e
 * armazenamento em memória com falhas injetáveis. No PostgreSQL real (RLS, privilégios do papel da API):
 * reports.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const servers: Array<{ app: { close(): Promise<unknown> } }> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.app.close()));
});

const webp = (shade = "#336699") => sharp({ create: { width: 64, height: 48, channels: 3, background: shade } }).webp().toBuffer();
const reportUrl = (id: string) => INSPECTION_REPORT_URL.replace(":id", id);
const imagesIn = (pdf: Buffer) => pdf.toString("latin1").match(/\/Subtype \/Image/g)?.length ?? 0;

async function setup(options: Parameters<typeof createInspectionsServer>[1] = {}) {
  const server = await createInspectionsServer(ORIGIN, options);
  servers.push(server);
  server.person("admin@x.test", { X: "SUPER_ADMIN" });
  const inspector = server.person("vistoriador@x.test", { X: "INSPECTOR" });
  server.person("outro@x.test", { X: "INSPECTOR" });
  const adminY = server.person("admin@y.test", { Y: "SUPER_ADMIN" });
  const type = server.activeType("X", "Vistoria Cautelar");
  server.tenantName("X", "Torres Centro");
  const own = server.add("X", inspector, {
    client_name: "Cliente do Relatório",
    plate: "ABC1D23",
    inspection_type_id: type,
    brand: "Volkswagen",
    model: "Gol",
    mileage: 48210,
  } as never);
  const ofY = server.add("Y", adminY, { client_name: "Da Y" });

  async function as(email: string) {
    const login = await server.app.inject({ method: "POST", url: LOGIN_URL, headers: write, payload: { email, password: "x" } });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.map((entry) => `${entry.name}=${entry.value}`).join("; ");
    const session = (await server.app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie } })).json().session.id as string;
    return {
      report: (id: string, query = "") => server.app.inject({ method: "GET", url: `${reportUrl(id)}${query}`, headers: { cookie } }),
      upload: async (id: string, category: string, shade?: string) => {
        const response = await server.app.inject({
          method: "POST",
          url: INSPECTION_PHOTOS_URL.replace(":id", id),
          headers: { ...write, cookie, "x-torres-session": session },
          payload: { category, mimeType: "image/webp", data: (await webp(shade)).toString("base64") },
        });
        expect(response.statusCode).toBe(201);
        return response.json() as { id: string };
      },
    };
  }
  return { server, own, ofY, as };
}

describe("relatório em PDF pela API (banco e armazenamento em memória)", () => {
  it("o responsável baixa o PDF: cabeçalhos privados, nome pelo número, páginas e uma imagem por foto", async () => {
    const { server, own, as } = await setup();
    const me = await as("vistoriador@x.test");
    await me.upload(own.id, "DOC_VEICULO", "#112233");
    await me.upload(own.id, "AVARIA", "#445566");
    await me.upload(own.id, "AVARIA", "#778899");
    server.checklist.push({ tenant_id: server.tenants.X, inspection_id: own.id, category: "ESTRUTURA", item_name: "Longarina dianteira", status: "CONFORME", notes: null, row_version: 1, updated_at: new Date().toISOString(), updated_by: own.responsible_account_id });

    const response = await me.report(own.id);
    expect(response.statusCode).toBe(200);
    expect(response.headers).toMatchObject({
      "content-type": "application/pdf",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "content-disposition": `attachment; filename="relatorio-vistoria-${own.number}.pdf"`,
    });
    const pdf = response.rawPayload;
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    const document = await PDFDocument.load(pdf);
    expect(document.getTitle()).toBe(`Relatório de vistoria nº ${own.number}`);
    expect(document.getPageCount()).toBeGreaterThanOrEqual(2);
    expect(imagesIn(pdf)).toBe(3);
    // Nenhuma chave, empresa ou id interno no arquivo nem nos logs.
    const text = pdf.toString("latin1");
    for (const value of [server.tenants.X, own.id, "tenants/"]) expect(text).not.toContain(value);
    expect(server.logs.join("\n")).not.toContain("tenants/");
  });

  it("SUPER_ADMIN da empresa gera o da vistoria do vistoriador; INSPECTOR de outra vistoria, outra empresa e id inexistente → 404 sem tocar o armazenamento", async () => {
    const { server, own, ofY, as } = await setup();
    const inspector = await as("vistoriador@x.test");
    await inspector.upload(own.id, "DOC_VEICULO");
    expect((await (await as("admin@x.test")).report(own.id)).statusCode).toBe(200);

    const reads = server.photoStorage.calls.filter((call) => call.op === "get").length;
    for (const [email, id] of [
      ["outro@x.test", own.id],
      ["admin@y.test", own.id],
      ["vistoriador@x.test", ofY.id],
      ["admin@x.test", "8f1f2d4e-1111-4222-8333-944455556666"],
    ] as const) {
      const response = await (await as(email)).report(id);
      expect(response.statusCode, `${email} → ${id}`).toBe(404);
      expect(response.headers["content-type"]).toMatch(/application\/json/);
      expect(response.json().error.code).toBe("INSPECTION_NOT_FOUND");
    }
    expect(server.photoStorage.calls.filter((call) => call.op === "get")).toHaveLength(reads);
  });

  it("vistoria excluída → 404; sem sessão → 401; id inválido, parâmetro extra (tenantId) → 400; HEAD não gera", async () => {
    const { server, own, as } = await setup();
    const admin = await as("admin@x.test");
    expect((await server.app.inject({ method: "GET", url: reportUrl(own.id) })).statusCode).toBe(401);
    expect((await admin.report("nao-e-uuid")).statusCode).toBe(400);
    const extra = await admin.report(own.id, `?tenantId=${server.tenants.Y}`);
    expect(extra.statusCode).toBe(400);
    expect((await server.app.inject({ method: "HEAD", url: reportUrl(own.id) })).statusCode).not.toBe(200);
    own.deleted_at = new Date().toISOString();
    expect((await admin.report(own.id)).statusCode).toBe(404);
  });

  it("sem fotos: PDF sem imagens; fotos indisponíveis (armazenamento fora, corrompida) viram aviso e o PDF sai mesmo assim", async () => {
    const { server, own, as } = await setup();
    const me = await as("vistoriador@x.test");
    const empty = await me.report(own.id);
    expect(empty.statusCode).toBe(200);
    expect(imagesIn(empty.rawPayload)).toBe(0);

    const first = await me.upload(own.id, "DOC_VEICULO");
    const second = await me.upload(own.id, "EXT_FRENTE_COMPLETA");
    await me.upload(own.id, "AVARIA");
    // Uma corrompida (o conteúdo deixa de bater com o registro) e outra ausente no armazenamento.
    const row = server.photos.find((photo) => photo.id === first.id)!;
    server.photoStorage.objects.get(row.object_key)!.body = Buffer.from("conteudo trocado");
    server.photoStorage.objects.delete(server.photos.find((photo) => photo.id === second.id)!.object_key);
    const partial = await me.report(own.id);
    expect(partial.statusCode).toBe(200);
    expect(imagesIn(partial.rawPayload)).toBe(1);
    const warnings = server.logs.filter((line) => line.includes("REPORT_PHOTO_UNAVAILABLE"));
    expect(warnings).toHaveLength(2);
    expect(warnings.join("\n")).toMatch(/"reason":"integrity"/);
    expect(warnings.join("\n")).toMatch(/"reason":"not_found"/);

    // Armazenamento fora do ar: as que sobraram também viram aviso, e o PDF sai.
    server.photoStorage.failNext("get", "unavailable");
    expect((await me.report(own.id)).statusCode).toBe(200);
    expect(server.logs.join("\n")).toMatch(/"reason":"unavailable"/);
    expect(warnings.join("\n")).not.toContain("tenants/");
  });

  it("foto ilegível (integridade confere, conteúdo não é imagem): aviso no PDF e evento com o motivo, sem chave", async () => {
    const { server, own, as } = await setup();
    const me = await as("vistoriador@x.test");
    const photo = await me.upload(own.id, "DOC_VEICULO");
    const row = server.photos.find((entry) => entry.id === photo.id)!;
    const garbage = Buffer.from("isto não é uma imagem");
    server.photoStorage.objects.get(row.object_key)!.body = garbage;
    row.size_bytes = garbage.length;
    row.sha256 = createHash("sha256").update(garbage).digest("hex");
    const response = await me.report(own.id);
    expect(response.statusCode).toBe(200);
    expect(imagesIn(response.rawPayload)).toBe(0);
    const warnings = server.logs.filter((line) => line.includes("REPORT_PHOTO_UNAVAILABLE"));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/"reason":"unreadable"/);
    // O id da foto vai no evento, mas a higienização dos logs da API mascara UUIDs (sequência longa = token opaco).
    expect(warnings[0]).toContain('"photoId":"[REDACTED]"');
    expect(warnings[0]).not.toContain(photo.id);
    expect(warnings[0]).not.toContain("tenants/");
  });

  it("falha no banco → erro sem detalhes; depois, gera normalmente", async () => {
    const { server, own, as } = await setup();
    const me = await as("vistoriador@x.test");
    server.state.failing = true;
    const failed = await me.report(own.id);
    expect(failed.statusCode).toBeGreaterThanOrEqual(500);
    expect(failed.headers["content-type"]).toMatch(/application\/json/);
    expect(failed.body).not.toMatch(/stack|banco indispon/i);
    server.state.failing = false;
    expect((await me.report(own.id)).statusCode).toBe(200);
  });

  it("falha na impressão → 500 REPORT_GENERATION_FAILED, registrada só com o código; a próxima tentativa funciona", async () => {
    let fail = true;
    const { server, own, as } = await setup({
      reportOptions: {
        render: async (definition) => {
          if (fail) throw new Error("pdfkit quebrou com dados sensíveis");
          return renderReportPdf(definition);
        },
      },
    });
    const me = await as("vistoriador@x.test");
    const failed = await me.report(own.id);
    expect(failed.statusCode).toBe(500);
    expect(failed.json().error).toMatchObject({ code: "REPORT_GENERATION_FAILED", message: "Não foi possível gerar o relatório. Tente novamente." });
    expect(server.logs.join("\n")).toContain("REPORT_RENDER_FAILED");
    expect(server.logs.join("\n")).not.toContain("dados sensíveis");
    fail = false;
    expect((await me.report(own.id)).statusCode).toBe(200);
  });

  it("gerações simultâneas além do limite → 503 REPORT_BUSY; as que couberam terminam", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { own, as } = await setup({
      reportOptions: {
        limits: { maxConcurrent: 1, maxQueued: 1 },
        render: async (definition) => {
          await gate;
          return renderReportPdf(definition);
        },
      },
    });
    const me = await as("vistoriador@x.test");
    const first = me.report(own.id);
    const second = me.report(own.id);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const third = await me.report(own.id);
    expect(third.statusCode).toBe(503);
    expect(third.json().error.code).toBe("REPORT_BUSY");
    release();
    expect([(await first).statusCode, (await second).statusCode]).toEqual([200, 200]);
  });
});
