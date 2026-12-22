import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { INSPECTION_PHOTO_CONTENT_URL, INSPECTION_PHOTO_URL, INSPECTION_PHOTOS_URL } from "../../server/src/modules/vistoria/photos/photos.routes.ts";
import { createInspectionsServer } from "../helpers/torres-inspections-server.ts";

/**
 * P1.6.7 — rotas de fotos SEM banco nem R2 reais: aplicação real (`buildApp`: sessão, política, validação, serviço e
 * repositório), banco em memória que interpreta o SQL do repositório com as regras do gatilho e armazenamento em
 * memória com falhas injetáveis. RLS, gatilhos e FKs no PostgreSQL real: photos.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const servers: Array<{ app: { close(): Promise<unknown> } }> = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.app.close()));
});

const webp = (shade = "#336699", width = 40, height = 30) => sharp({ create: { width, height, channels: 3, background: shade } }).webp().toBuffer();
const uploadBody = async (category = "EXT_FRENTE_COMPLETA", data?: Buffer) => ({ category, mimeType: "image/webp", data: (data ?? (await webp())).toString("base64") });

async function setup() {
  const server = await createInspectionsServer(ORIGIN);
  servers.push(server);
  const admin = server.person("admin@x.test", { X: "SUPER_ADMIN" });
  const inspector = server.person("vistoriador@x.test", { X: "INSPECTOR" });
  const other = server.person("outro@x.test", { X: "INSPECTOR" });
  const adminY = server.person("admin@y.test", { Y: "SUPER_ADMIN" });
  const own = server.add("X", inspector, { client_name: "Do vistoriador" });
  const ofY = server.add("Y", adminY, { client_name: "Da Y" });

  async function as(email: string) {
    const login = await server.app.inject({ method: "POST", url: LOGIN_URL, headers: write, payload: { email, password: "x" } });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies.map((entry) => `${entry.name}=${entry.value}`).join("; ");
    const session = (await server.app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie } })).json().session.id as string;
    const writeHeaders = { ...write, cookie, "x-torres-session": session };
    const photosUrl = (id: string) => INSPECTION_PHOTOS_URL.replace(":id", id);
    const photoUrl = (id: string, photoId: string) => INSPECTION_PHOTO_URL.replace(":id", id).replace(":photoId", photoId);
    return {
      list: (id: string) => server.app.inject({ method: "GET", url: photosUrl(id), headers: { cookie } }),
      upload: async (id: string, payload: unknown) => server.app.inject({ method: "POST", url: photosUrl(id), headers: writeHeaders, payload: payload as object }),
      content: (id: string, photoId: string) =>
        server.app.inject({ method: "GET", url: INSPECTION_PHOTO_CONTENT_URL.replace(":id", id).replace(":photoId", photoId), headers: { cookie } }),
      remove: (id: string, photoId: string) => server.app.inject({ method: "DELETE", url: photoUrl(id, photoId), headers: writeHeaders, payload: {} }),
      rawUpload: (id: string, headers: Record<string, string>, payload: string) => server.app.inject({ method: "POST", url: photosUrl(id), headers: { cookie, ...headers }, payload }),
    };
  }
  return { server, admin, inspector, other, adminY, own, ofY, as };
}

describe("fotos pela API (banco e armazenamento em memória)", () => {
  it("enviar, listar, ler e excluir: chave com a empresa e a vistoria, conteúdo idêntico, metadados sem a chave", async () => {
    const { server, own, as } = await setup();
    const me = await as("vistoriador@x.test");
    const data = await webp();
    const created = await me.upload(own.id, await uploadBody("EXT_FRENTE_COMPLETA", data));
    expect(created.statusCode).toBe(201);
    const photo = created.json();
    expect(photo).toMatchObject({ category: "EXT_FRENTE_COMPLETA", mimeType: "image/webp", sizeBytes: data.length, width: 40, height: 30 });
    expect(JSON.stringify(photo)).not.toMatch(/tenants\/|object|key/i);

    const [row] = server.photos;
    expect(row).toMatchObject({ id: photo.id, tenant_id: server.tenants.X, inspection_id: own.id, deleted_at: null, purged_at: null });
    expect(row!.stored_at).not.toBeNull();
    expect(row!.object_key).toBe(`tenants/${server.tenants.X}/inspections/${own.id}/photos/${photo.id}`);
    expect(server.photoStorage.objects.get(row!.object_key)!.body.equals(data)).toBe(true);

    const listed = await me.list(own.id);
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({ inspectionId: own.id, editable: true, maxPhotos: 200, photos: [photo] });

    const content = await me.content(own.id, photo.id);
    expect(content.statusCode).toBe(200);
    expect(content.rawPayload.equals(data)).toBe(true);
    expect(content.headers).toMatchObject({ "content-type": "image/webp", "cache-control": "private, no-store", "x-content-type-options": "nosniff" });

    const removed = await me.remove(own.id, photo.id);
    expect(removed.statusCode).toBe(204);
    expect(row).toMatchObject({ deleted_at: expect.any(String), purged_at: expect.any(String) });
    expect(server.photoStorage.objects.size).toBe(0);
    expect((await me.list(own.id)).json().photos).toEqual([]);
    expect((await me.content(own.id, photo.id)).statusCode).toBe(404);
    expect((await me.remove(own.id, photo.id)).statusCode).toBe(404);
  });

  it("isolamento: outra empresa, outro responsável e foto de outra vistoria → 404; nada é lido nem alterado", async () => {
    const { server, own, ofY, as, admin } = await setup();
    const me = await as("vistoriador@x.test");
    const photo = (await me.upload(own.id, await uploadBody())).json();
    const ofAdmin = server.add("X", admin, {});
    const objects = server.photoStorage.objects.size;

    for (const email of ["admin@y.test", "outro@x.test"]) {
      const intruder = await as(email);
      expect((await intruder.list(own.id)).statusCode, email).toBe(404);
      expect((await intruder.content(own.id, photo.id)).statusCode, email).toBe(404);
      expect((await intruder.remove(own.id, photo.id)).statusCode, email).toBe(404);
      expect((await intruder.upload(own.id, await uploadBody("EXT_LATERAL_ESQ"))).statusCode, email).toBe(404);
    }
    // A foto existe, mas não nesta vistoria (nem na da outra empresa).
    const adminX = await as("admin@x.test");
    expect((await adminX.content(ofAdmin.id, photo.id)).statusCode).toBe(404);
    expect((await adminX.remove(ofAdmin.id, photo.id)).statusCode).toBe(404);
    const adminY = await as("admin@y.test");
    expect((await adminY.content(ofY.id, photo.id)).statusCode).toBe(404);
    // SUPER_ADMIN da empresa vê e administra a do vistoriador.
    expect((await adminX.content(own.id, photo.id)).statusCode).toBe(200);
    expect(server.photos.filter((row) => row.deleted_at !== null)).toEqual([]);
    expect(server.photoStorage.objects.size).toBe(objects);
  });

  it("empresa, vistoria ou chave no corpo e tipos convertíveis → 400; nada gravado", async () => {
    const { server, own, as } = await setup();
    const me = await as("vistoriador@x.test");
    const valid = await uploadBody();
    for (const payload of [
      { ...valid, tenantId: server.tenants.Y },
      { ...valid, inspectionId: own.id },
      { ...valid, objectKey: "tenants/x/photos/y" },
      { ...valid, category: 123 },
      { ...valid, data: ["a"] },
      { category: "OUTRA", mimeType: "image/webp", data: valid.data },
    ]) {
      expect((await me.upload(own.id, payload)).statusCode, JSON.stringify(Object.keys(payload))).toBe(400);
    }
    // CSRF: sem JSON não há escrita.
    expect((await me.rawUpload(own.id, { origin: ORIGIN, "x-torres-request": "1", "content-type": "image/webp" }, "abc")).statusCode).toBeOneOf([403, 415]);
    expect(server.photos).toEqual([]);
    expect(server.photoStorage.calls).toEqual([]);
  });

  it("limites: categoria única cheia → 409; múltipla aceita várias; só rascunho → 409", async () => {
    const { server, own, as } = await setup();
    const me = await as("vistoriador@x.test");
    expect((await me.upload(own.id, await uploadBody("EXT_FRENTE_COMPLETA"))).statusCode).toBe(201);
    const full = await me.upload(own.id, await uploadBody("EXT_FRENTE_COMPLETA", await webp("#ff0000")));
    expect(full.statusCode).toBe(409);
    expect(full.json().error.code).toBe("PHOTO_CATEGORY_FULL");
    for (const shade of ["#111111", "#222222", "#333333"]) expect((await me.upload(own.id, await uploadBody("AVARIA", await webp(shade)))).statusCode).toBe(201);
    expect(server.photoStorage.objects.size).toBe(4);

    own.status = "ARCHIVED";
    const archived = await me.upload(own.id, await uploadBody("EXT_LATERAL_ESQ"));
    expect(archived.statusCode).toBe(409);
    expect(archived.json().error.code).toBe("INSPECTION_INVALID_STATE");
    const photo = server.photos[0]!;
    expect((await me.remove(own.id, photo.id)).statusCode).toBe(409);
    const listed = (await me.list(own.id)).json();
    expect(listed.editable).toBe(false);
    expect(listed.photos).toHaveLength(4);
    expect((await me.content(own.id, photo.id)).statusCode).toBe(200);
  });

  it("falha ao gravar o arquivo → 503; o registro é descartado e nada sobra no armazenamento", async () => {
    const { server, own, as } = await setup();
    const me = await as("vistoriador@x.test");
    server.photoStorage.failNext("put", "unavailable");
    const response = await me.upload(own.id, await uploadBody());
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe("PHOTO_STORAGE_UNAVAILABLE");
    expect(server.photos).toEqual([expect.objectContaining({ stored_at: null, deleted_at: expect.any(String), purged_at: expect.any(String) })]);
    expect(server.photoStorage.objects.size).toBe(0);
    expect((await me.list(own.id)).json().photos).toEqual([]);
    // A vaga continua livre: a nova tentativa funciona.
    expect((await me.upload(own.id, await uploadBody())).statusCode).toBe(201);
  });

  it("vistoria sai do rascunho enquanto o arquivo é gravado → 409; registro descartado e arquivo removido", async () => {
    const { server, own, as } = await setup();
    const me = await as("vistoriador@x.test");
    const hold = server.photoStorage.holdNext("put");
    const pending = me.upload(own.id, await uploadBody());
    await hold.reached;
    own.status = "ARCHIVED";
    hold.release();
    const response = await pending;
    expect(response.statusCode).toBe(409);
    expect(server.photos).toEqual([expect.objectContaining({ stored_at: null, deleted_at: expect.any(String), purged_at: expect.any(String) })]);
    expect(server.photoStorage.objects.size).toBe(0);
  });

  it("leitura: arquivo ausente → 404; corrompido ou armazenamento fora → 503 (nada entregue)", async () => {
    const { server, own, as } = await setup();
    const me = await as("vistoriador@x.test");
    const photo = (await me.upload(own.id, await uploadBody())).json();
    server.photoStorage.failNext("get", "corrupt");
    expect((await me.content(own.id, photo.id)).statusCode).toBe(503);
    server.photoStorage.failNext("get", "unavailable");
    expect((await me.content(own.id, photo.id)).statusCode).toBe(503);
    server.photoStorage.objects.clear();
    expect((await me.content(own.id, photo.id)).statusCode).toBe(404);
  });

  it("exclusão com o armazenamento fora: a foto sai da vistoria e o arquivo fica registrado para a limpeza", async () => {
    const { server, own, as } = await setup();
    const me = await as("vistoriador@x.test");
    const photo = (await me.upload(own.id, await uploadBody())).json();
    server.photoStorage.failNext("delete", "unavailable");
    expect((await me.remove(own.id, photo.id)).statusCode).toBe(204);
    expect(server.photos[0]).toMatchObject({ deleted_at: expect.any(String), purged_at: null });
    expect(server.photoStorage.objects.size).toBe(1);
    expect((await me.list(own.id)).json().photos).toEqual([]);
  });

  it("logs sem chave do objeto, conteúdo nem empresa", async () => {
    const { server, own, as } = await setup();
    const me = await as("vistoriador@x.test");
    server.photoStorage.failNext("put", "unavailable");
    const body = await uploadBody();
    await me.upload(own.id, body);
    const logs = server.logs.join("");
    expect(logs).toContain("PHOTO_STORE_FAILED");
    expect(logs).not.toContain("tenants/");
    expect(logs).not.toContain(body.data.slice(0, 40));
  });
});
