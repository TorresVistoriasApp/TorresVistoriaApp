import { createHash } from "node:crypto";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseQueryError } from "../../server/src/infra/database/postgres.ts";
import { LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { CHECKLIST_CATALOG } from "../../server/src/modules/vistoria/checklist/checklist-catalog.ts";
import { INSPECTION_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { INSPECTION_ASSESSMENT_URL, INSPECTION_COMPLETE_URL, INSPECTION_LAUDO_CONTENT_URL, INSPECTION_LAUDO_URL } from "../../server/src/modules/vistoria/laudos/laudo.routes.ts";
import { INSPECTION_PHOTOS_URL } from "../../server/src/modules/vistoria/photos/photos.routes.ts";
import { renderReportPdf } from "../../server/src/modules/vistoria/reports/report-renderer.ts";
import { INSPECTION_REPORT_URL } from "../../server/src/modules/vistoria/reports/report.routes.ts";
import { createInspectionsServer } from "../helpers/torres-inspections-server.ts";

/**
 * P1.6.10 — laudo e conclusão pela API, SEM banco nem R2 reais: aplicação real (`buildApp`: sessão, política,
 * validação, serviço, repositórios, impressão), banco em memória que interpreta o SQL com as regras dos gatilhos e
 * armazenamento em memória com falhas injetáveis. Concorrência real, RLS e gatilhos no PostgreSQL:
 * laudos.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const servers: Array<{ app: { close(): Promise<unknown> } }> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.app.close()));
});

const url = (template: string, id: string) => template.replace(":id", id);
const webp = (shade = "#336699") => sharp({ create: { width: 64, height: 48, channels: 3, background: shade } }).webp().toBuffer();
const NOTES = "Veículo sem avarias estruturais; pintura original.";

async function setup(options: Parameters<typeof createInspectionsServer>[1] = {}) {
  const server = await createInspectionsServer(ORIGIN, options);
  servers.push(server);
  server.person("admin@x.test", { X: "SUPER_ADMIN" });
  const inspector = server.person("vistoriador@x.test", { X: "INSPECTOR" });
  server.person("outro@x.test", { X: "INSPECTOR" });
  server.person("admin@y.test", { Y: "SUPER_ADMIN" });
  const type = server.activeType("X", "Vistoria Cautelar");
  const ready = (fields: Record<string, unknown> = {}) =>
    server.add("X", inspector, {
      inspection_type_id: type,
      inspection_date: "2026-12-20",
      client_name: "Cliente do Laudo",
      plate: "ABC1D23",
      chassis: "9BWZZZ377VT004251",
      brand: "Volkswagen",
      model: "Gol",
      situation: "PARTICULAR",
      ...fields,
    } as never);
  /** Todo o checklist respondido como conforme. */
  const answerAll = (inspectionId: string, tenant = server.tenants.X) => {
    for (const category of CHECKLIST_CATALOG) {
      for (const item of category.items) {
        server.checklist.push({ tenant_id: tenant, inspection_id: inspectionId, category: category.key, item_name: item.name, status: "CONFORME", notes: null, row_version: 1, updated_at: new Date().toISOString(), updated_by: inspector });
      }
    }
  };

  async function as(email: string) {
    const login = await server.app.inject({ method: "POST", url: LOGIN_URL, headers: write, payload: { email, password: "x" } });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.map((entry) => `${entry.name}=${entry.value}`).join("; ");
    const session = (await server.app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie } })).json().session.id as string;
    const headers = { ...write, cookie, "x-torres-session": session };
    return {
      overview: (id: string) => server.app.inject({ method: "GET", url: url(INSPECTION_LAUDO_URL, id), headers: { cookie } }),
      assess: (id: string, payload: object) => server.app.inject({ method: "PUT", url: url(INSPECTION_ASSESSMENT_URL, id), headers, payload }),
      complete: (id: string, payload: object) => server.app.inject({ method: "POST", url: url(INSPECTION_COMPLETE_URL, id), headers, payload }),
      content: (id: string) => server.app.inject({ method: "GET", url: url(INSPECTION_LAUDO_CONTENT_URL, id), headers: { cookie } }),
      report: (id: string) => server.app.inject({ method: "GET", url: url(INSPECTION_REPORT_URL, id), headers: { cookie } }),
      patch: (id: string, payload: object) => server.app.inject({ method: "PATCH", url: url(INSPECTION_URL, id), headers, payload }),
      archive: (id: string, rowVersion: number) => server.app.inject({ method: "POST", url: `${url(INSPECTION_URL, id)}/archive`, headers, payload: { rowVersion } }),
      checklist: (id: string) =>
        server.app.inject({ method: "PUT", url: `${url(INSPECTION_URL, id)}/checklist/items`, headers, payload: { category: "ESTRUTURA", itemName: "Longarina dianteira", status: "NA", notes: null, rowVersion: 1 } }),
      upload: async (id: string, category = "DOC_VEICULO") =>
        server.app.inject({ method: "POST", url: url(INSPECTION_PHOTOS_URL, id), headers, payload: { category, mimeType: "image/webp", data: (await webp()).toString("base64") } }),
    };
  }
  /** Rascunho pronto para concluir: campos, checklist, uma foto e a avaliação técnica. */
  async function prepared(email = "vistoriador@x.test") {
    const inspection = ready();
    answerAll(inspection.id);
    const me = await as(email);
    expect((await me.upload(inspection.id)).statusCode).toBe(201);
    expect((await me.assess(inspection.id, { opinion: "APROVADO", technicalNotes: NOTES, rowVersion: 0 })).statusCode).toBe(200);
    return { inspection, me };
  }
  return { server, ready, answerAll, as, prepared };
}

describe("laudo e conclusão pela API (banco e armazenamento em memória)", () => {
  it("do rascunho ao laudo: requisitos, avaliação técnica, conclusão, PDF guardado e conferido no download", async () => {
    const { server, ready, answerAll, as } = await setup();
    const inspection = ready();
    const me = await as("vistoriador@x.test");

    const before = await me.overview(inspection.id);
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({ inspectionId: inspection.id, status: "DRAFT", editable: true, laudo: null, assessment: { opinion: null, technicalNotes: null, rowVersion: 0 } });
    expect(before.json().requirements.ready).toBe(false);
    expect(before.json().requirements.missing.map((item: { code: string }) => item.code)).toEqual(["CHECKLIST_PENDING", "PHOTOS_MISSING", "OPINION_MISSING", "TECHNICAL_NOTES_MISSING"]);

    answerAll(inspection.id);
    expect((await me.upload(inspection.id)).statusCode).toBe(201);
    const assessed = await me.assess(inspection.id, { opinion: "APROVADO_COM_OBSERVACOES", technicalNotes: `  ${NOTES}\r\nSegunda linha.  `, rowVersion: 0 });
    expect(assessed.statusCode).toBe(200);
    expect(assessed.json()).toMatchObject({ assessment: { opinion: "APROVADO_COM_OBSERVACOES", technicalNotes: `${NOTES}\nSegunda linha.`, rowVersion: 1 }, requirements: { ready: true, missing: [] } });

    const completed = await me.complete(inspection.id, { rowVersion: inspection.row_version });
    expect(completed.statusCode).toBe(200);
    const body = completed.json();
    expect(body.inspection).toMatchObject({ id: inspection.id, status: "COMPLETED", rowVersion: 2 });
    expect(body.laudo.laudoNumber).toMatch(/^TV-\d{4}-0{5}1$/);
    expect(body.laudo.verificationCode).toMatch(/^TV-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(JSON.stringify(body)).not.toMatch(/tenants\/|objectKey|object_key/);

    const [row] = server.laudos;
    expect(row).toMatchObject({ tenant_id: server.tenants.X, inspection_id: inspection.id, object_key: `tenants/${server.tenants.X}/inspections/${inspection.id}/laudos/${body.laudo.id}.pdf` });
    const stored = server.photoStorage.objects.get(row!.object_key as string)!;
    expect(stored.contentType).toBe("application/pdf");
    expect(createHash("sha256").update(stored.body).digest("hex")).toBe(body.laudo.sha256);

    const download = await me.content(inspection.id);
    expect(download.statusCode).toBe(200);
    expect(download.headers).toMatchObject({ "content-type": "application/pdf", "cache-control": "private, no-store", "x-content-type-options": "nosniff", "content-disposition": `attachment; filename="laudo-vistoria-${inspection.number}.pdf"` });
    expect(download.rawPayload.equals(stored.body)).toBe(true);
    const pdf = await PDFDocument.load(download.rawPayload);
    expect(pdf.getTitle()).toBe(`Laudo de vistoria nº ${inspection.number}`);
    expect(download.rawPayload.toString("latin1")).not.toContain(server.tenants.X);

    const after = (await me.overview(inspection.id)).json();
    expect(after).toMatchObject({ status: "COMPLETED", editable: false, laudo: body.laudo, requirements: { ready: false, missing: [] } });
  });

  it("concluída não volta a ser editada: dados, avaliação, checklist, fotos e nova conclusão recusados; relatório continua disponível", async () => {
    const { prepared } = await setup();
    const { inspection, me } = await prepared();
    expect((await me.complete(inspection.id, { rowVersion: 1 })).statusCode).toBe(200);
    for (const response of [
      await me.patch(inspection.id, { rowVersion: 2, clientName: "Outro" }),
      await me.assess(inspection.id, { opinion: "REPROVADO", technicalNotes: NOTES, rowVersion: 1 }),
      await me.checklist(inspection.id),
      await me.upload(inspection.id, "EXT_FRENTE_COMPLETA"),
      await me.complete(inspection.id, { rowVersion: 2 }),
    ]) {
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("INSPECTION_INVALID_STATE");
    }
    const report = await me.report(inspection.id);
    expect(report.statusCode).toBe(200);
    expect(report.headers["content-type"]).toBe("application/pdf");
  });

  it("requisitos faltando → 422 com a lista; nada é emitido nem gravado", async () => {
    const { server, ready, as } = await setup();
    const inspection = ready({ plate: null, chassis: null });
    const me = await as("vistoriador@x.test");
    await me.assess(inspection.id, { opinion: "APROVADO", technicalNotes: "curta", rowVersion: 0 });
    const response = await me.complete(inspection.id, { rowVersion: 1 });
    expect(response.statusCode).toBe(422);
    const error = response.json().error;
    expect(error.code).toBe("INSPECTION_INCOMPLETE");
    expect(error.details.map((detail: { rule: string }) => detail.rule)).toEqual(["FIELDS_MISSING", "CHECKLIST_PENDING", "PHOTOS_MISSING", "TECHNICAL_NOTES_MISSING"]);
    expect(error.details[0].message).toBe("Preencha: Placa, Chassi.");
    expect(server.laudos).toEqual([]);
    expect(server.photoStorage.calls.filter((call) => call.op === "put")).toEqual([]);
    expect(inspection.status).toBe("DRAFT");
  });

  it("versões: conclusão com versão antiga → 409 sem emitir; avaliação com versão antiga → 409 sem sobrescrever", async () => {
    const { server, prepared } = await setup();
    const { inspection, me } = await prepared();
    const stale = await me.complete(inspection.id, { rowVersion: 7 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.code).toBe("INSPECTION_VERSION_CONFLICT");
    expect(server.laudos).toEqual([]);
    const conflict = await me.assess(inspection.id, { opinion: "REPROVADO", technicalNotes: NOTES, rowVersion: 0 });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe("ASSESSMENT_VERSION_CONFLICT");
    expect(server.assessments[0]).toMatchObject({ opinion: "APROVADO", row_version: 1 });
  });

  it("escopo: outro vistoriador e outra empresa → 404 em tudo; SUPER_ADMIN conclui a do vistoriador; empresa no corpo → 400", async () => {
    const { server, prepared, as } = await setup();
    const { inspection } = await prepared();
    for (const email of ["outro@x.test", "admin@y.test"]) {
      const other = await as(email);
      for (const response of [
        await other.overview(inspection.id),
        await other.assess(inspection.id, { opinion: "REPROVADO", technicalNotes: NOTES, rowVersion: 1 }),
        await other.complete(inspection.id, { rowVersion: 1 }),
        await other.content(inspection.id),
      ]) {
        expect(response.statusCode, email).toBe(404);
        expect(response.json().error.code).toBe("INSPECTION_NOT_FOUND");
      }
    }
    const admin = await as("admin@x.test");
    expect((await admin.complete(inspection.id, { rowVersion: 1, tenantId: server.tenants.Y })).statusCode).toBe(400);
    expect((await admin.assess(inspection.id, { opinion: "APROVADO", technicalNotes: NOTES, rowVersion: 1, accountId: "x" })).statusCode).toBe(400);
    expect((await admin.complete(inspection.id, { rowVersion: "1" })).statusCode).toBe(400);
    const done = await admin.complete(inspection.id, { rowVersion: 1 });
    expect(done.statusCode).toBe(200);
    expect(server.laudos[0]!.issued_by_account_id).not.toBe(inspection.responsible_account_id);
  });

  it("armazenamento fora: 503 e NADA concluído (sem laudo, sem arquivo); sem laudo emitido, download → 404", async () => {
    const { server, prepared } = await setup();
    const { inspection, me } = await prepared();
    expect((await me.content(inspection.id)).json().error.code).toBe("LAUDO_NOT_FOUND");
    server.photoStorage.failNext("put", "unavailable");
    const failed = await me.complete(inspection.id, { rowVersion: 1 });
    expect(failed.statusCode).toBe(503);
    expect(failed.json().error.code).toBe("LAUDO_STORAGE_UNAVAILABLE");
    expect([inspection.status, server.laudos.length]).toEqual(["DRAFT", 0]);
    expect([...server.photoStorage.objects.keys()].filter((key) => key.includes("/laudos/"))).toEqual([]);
    expect((await me.complete(inspection.id, { rowVersion: 1 })).statusCode).toBe(200);
  });

  it("foto indisponível no armazenamento: 503, nada concluído, nenhum PDF gravado", async () => {
    const { server, prepared } = await setup();
    const { inspection, me } = await prepared();
    server.photoStorage.objects.delete(server.photos[0]!.object_key);
    const failed = await me.complete(inspection.id, { rowVersion: 1 });
    expect(failed.statusCode).toBe(503);
    expect(failed.json().error.code).toBe("LAUDO_PHOTOS_UNAVAILABLE");
    expect(server.photoStorage.calls.filter((call) => call.op === "put" && call.key.includes("/laudos/"))).toEqual([]);
    expect([inspection.status, server.laudos.length]).toEqual(["DRAFT", 0]);
    expect(server.logs.join("\n")).toContain("LAUDO_PHOTO_UNAVAILABLE");
    expect(server.logs.join("\n")).not.toContain("tenants/");
  });

  it("falha na impressão → 500 sem detalhes; falha no banco DEPOIS de gravar o PDF → transação desfeita e arquivo removido", async () => {
    let failRender = true;
    const { server, prepared } = await setup({
      laudoOptions: {
        render: async (definition) => {
          if (failRender) throw new Error("pdfkit quebrou com dados sensíveis");
          return renderReportPdf(definition);
        },
      },
    });
    const { inspection, me } = await prepared();
    const failed = await me.complete(inspection.id, { rowVersion: 1 });
    expect(failed.statusCode).toBe(500);
    expect(failed.json().error.code).toBe("LAUDO_GENERATION_FAILED");
    expect(server.logs.join("\n")).not.toContain("dados sensíveis");

    failRender = false;
    const push = server.laudos.push.bind(server.laudos);
    server.laudos.push = () => {
      throw new DatabaseQueryError("23505");
    };
    expect((await me.complete(inspection.id, { rowVersion: 1 })).statusCode).toBe(500);
    server.laudos.push = push;
    const puts = server.photoStorage.calls.filter((call) => call.op === "put" && call.key.includes("/laudos/"));
    expect(puts).toHaveLength(1);
    expect(server.photoStorage.objects.has(puts[0]!.key)).toBe(false);
    expect(inspection.status).toBe("DRAFT");
    expect((await me.complete(inspection.id, { rowVersion: 1 })).statusCode).toBe(200);
  });

  it("download confere o arquivo: PDF alterado no armazenamento não é entregue", async () => {
    const { server, prepared } = await setup();
    const { inspection, me } = await prepared();
    await me.complete(inspection.id, { rowVersion: 1 });
    const key = server.laudos[0]!.object_key as string;
    server.photoStorage.objects.get(key)!.body = Buffer.from("%PDF-1.3 adulterado");
    const response = await me.content(inspection.id);
    expect(response.statusCode).toBe(503);
    expect(server.logs.join("\n")).toContain("LAUDO_INTEGRITY_MISMATCH");
  });

  it("arquivar concluída: com laudo, arquiva; sem laudo (concluída antiga), 409 INSPECTION_REPORT_REQUIRED", async () => {
    const { server, prepared, ready, as } = await setup();
    const { inspection, me } = await prepared();
    await me.complete(inspection.id, { rowVersion: 1 });
    const archived = await me.archive(inspection.id, 2);
    expect(archived.statusCode).toBe(200);
    expect(archived.json()).toMatchObject({ status: "ARCHIVED", rowVersion: 3 });
    const legacy = ready({ status: "COMPLETED" });
    const refused = await (await as("vistoriador@x.test")).archive(legacy.id, 1);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.code).toBe("INSPECTION_REPORT_REQUIRED");
    expect(server.laudos).toHaveLength(1);
  });

  it("avaliação técnica: valores inválidos recusados; texto vazio vira nulo; sem mudança não cria versão", async () => {
    const { ready, as } = await setup();
    const inspection = ready();
    const me = await as("vistoriador@x.test");
    for (const payload of [
      { opinion: "OTIMO", technicalNotes: null, rowVersion: 0 },
      { opinion: null, technicalNotes: "x".repeat(5001), rowVersion: 0 },
      { opinion: null, technicalNotes: "tem\u0007controle", rowVersion: 0 },
      { opinion: null, technicalNotes: null },
      { opinion: null, technicalNotes: null, rowVersion: -1 },
    ]) {
      expect((await me.assess(inspection.id, payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    const blank = await me.assess(inspection.id, { opinion: null, technicalNotes: "   ", rowVersion: 0 });
    expect(blank.json().assessment).toMatchObject({ opinion: null, technicalNotes: null, rowVersion: 0 });
    const first = await me.assess(inspection.id, { opinion: "REPROVADO", technicalNotes: NOTES, rowVersion: 0 });
    expect(first.json().assessment.rowVersion).toBe(1);
    const same = await me.assess(inspection.id, { opinion: "REPROVADO", technicalNotes: NOTES, rowVersion: 1 });
    expect(same.json().assessment.rowVersion).toBe(1);
  });
});
