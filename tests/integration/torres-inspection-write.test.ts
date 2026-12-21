// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { TorresApiError } from "@/infra/torres-api/errors";
import { createTorresApiClient } from "@/infra/torres-api/http-client";
import { createTorresVistoriaApi, type TorresInspectionInput } from "@/infra/torres-api/vistoria-api";
import { createInspectionsServer } from "../helpers/torres-inspections-server";

/**
 * P1.6.4.1 — criação e edição de vistoria: cliente REAL contra as rotas REAIS do servidor (sessão, CSRF,
 * validação, serviço e formato), sobre dados em memória. Transação, trava e concorrência no PostgreSQL:
 * tests/server/inspection-lifecycle-routes.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const CONTENT = {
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
  manufactureYear: 2024,
  modelYear: 2025,
  mileage: 0,
  situation: "LEILAO",
} satisfies TorresInspectionInput;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup() {
  const server = await createInspectionsServer(ORIGIN);
  cleanups.push(() => server.app.close());
  const send = (cookie: string | null) => async (url: string, init: RequestInit) => {
    const response = await server.app.inject({
      method: init.method as "GET",
      url,
      headers: { ...(init.headers as Record<string, string>), ...(init.method === "GET" ? {} : { origin: ORIGIN }), ...(cookie ? { cookie } : {}) },
      ...(init.body ? { payload: init.body as string } : {}),
    });
    return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode, headers: { "content-type": "application/json" } });
  };
  const signIn = async (email: string) => {
    const headers = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
    const response = await server.app.inject({ method: "POST", url: "/api/v1/vistoria/auth/login", headers, payload: { email, password: "x" } });
    const cookie = String([response.headers["set-cookie"]].flat()[0]).split(";", 1)[0]!;
    const identity = (await server.app.inject({ method: "GET", url: "/api/v1/vistoria/session/identity", headers: { cookie } })).json() as { session: { id: string } };
    const session = { id: identity.session.id, isCurrent: () => true };
    return {
      api: createTorresVistoriaApi(createTorresApiClient({ baseUrl: "", fetch: send(cookie), session: () => session })),
      logout: () => server.app.inject({ method: "POST", url: "/api/v1/vistoria/auth/logout", headers: { ...headers, cookie, "x-torres-session": session.id }, payload: {} }),
      cookie,
      session,
    };
  };
  return { server, send, signIn };
}
const failure = async (promise: Promise<unknown>): Promise<TorresApiError> => {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(TorresApiError);
  return error as TorresApiError;
};

describe("criação", () => {
  it("os 20 campos chegam ao servidor e voltam; empresa, responsável e número são da sessão", async () => {
    const { server, signIn } = await setup();
    const account = server.person("a@x.test", { X: "INSPECTOR" });
    const inspectionTypeId = server.activeType("X");
    const { api } = await signIn("a@x.test");
    const created = await api.createInspection({ ...CONTENT, inspectionTypeId });
    expect(created).toMatchObject({ ...CONTENT, inspectionTypeId, inspectionTime: "09:30:00", number: 1, status: "DRAFT", rowVersion: 1, responsibleAccountId: account, createdByAccountId: account });
    expect(await api.getInspection(created.id)).toEqual(created);
    expect((await api.listInspections()).items.map((item) => item.id)).toEqual([created.id]);
  });

  it("campos ausentes ficam vazios (null)", async () => {
    const { server, signIn } = await setup();
    server.person("a@x.test", { X: "SUPER_ADMIN" });
    const { api } = await signIn("a@x.test");
    expect(await api.createInspection({ clientName: "Ana" })).toMatchObject({ clientName: "Ana", plate: null, mileage: null, inspectionTypeId: null });
  });
});

describe("edição", () => {
  it("muda só o informado, limpa com null, mantém o ausente e avança a versão", async () => {
    const { server, signIn } = await setup();
    server.person("a@x.test", { X: "INSPECTOR" });
    const { api } = await signIn("a@x.test");
    const created = await api.createInspection(CONTENT);
    const updated = await api.updateInspection(created.id, { rowVersion: created.rowVersion, clientPhone: null, mileage: 120 });
    expect(updated).toEqual({ ...created, clientPhone: null, mileage: 120, rowVersion: 2 });
    expect(await api.getInspection(created.id)).toEqual(updated);
  });

  it("sem mudança efetiva: a mesma versão", async () => {
    const { server, signIn } = await setup();
    server.person("a@x.test", { X: "INSPECTOR" });
    const { api } = await signIn("a@x.test");
    const created = await api.createInspection(CONTENT);
    expect(await api.updateInspection(created.id, { rowVersion: 1, inspectionTime: "09:30", clientName: CONTENT.clientName })).toEqual(created);
  });

  it("409: versão antiga ou vistoria arquivada; nada muda", async () => {
    const { server, signIn } = await setup();
    const account = server.person("a@x.test", { X: "INSPECTOR" });
    const { api } = await signIn("a@x.test");
    const { id } = await api.createInspection({ clientName: "Original" });
    await api.updateInspection(id, { rowVersion: 1, clientName: "Primeira" });
    expect(await failure(api.updateInspection(id, { rowVersion: 1, clientName: "Atrasada" }))).toMatchObject({ status: 409, code: "INSPECTION_VERSION_CONFLICT" });
    expect(await api.getInspection(id)).toMatchObject({ clientName: "Primeira", rowVersion: 2 });

    const archived = server.add("X", account, { status: "ARCHIVED", status_before_archive: "DRAFT", client_name: "Arquivada" });
    expect(await failure(api.updateInspection(archived.id, { rowVersion: 1, clientName: "Não" }))).toMatchObject({ status: 409, code: "INSPECTION_INVALID_STATE" });
    expect(await api.getInspection(archived.id)).toMatchObject({ clientName: "Arquivada", rowVersion: 1 });
  });

  it("404: de outra empresa, de outro responsável ou inexistente; nada muda", async () => {
    const { server, signIn } = await setup();
    const a = server.person("a@x.test", { X: "INSPECTOR" });
    const b = server.person("b@x.test", { X: "INSPECTOR" });
    const others = [server.add("Y", a, { client_name: "Intocada" }), server.add("X", b, { client_name: "Intocada" })];
    const { api } = await signIn("a@x.test");
    for (const id of [...others.map((row) => row.id), "00000000-0000-4000-8000-000000000999"]) {
      expect(await failure(api.updateInspection(id, { rowVersion: 1, clientName: "Não" }))).toMatchObject({ kind: "not_found", status: 404, code: "INSPECTION_NOT_FOUND" });
    }
    for (const row of others) expect(row).toMatchObject({ client_name: "Intocada", row_version: 1 });
  });
});

describe("erros comuns às duas escritas", () => {
  it("400 real do servidor: os campos recusados, sem os valores, e nada gravado", async () => {
    const { server, signIn } = await setup();
    server.person("a@x.test", { X: "INSPECTOR" });
    const { api } = await signIn("a@x.test");
    const { id } = await api.createInspection({ clientName: "Original" });
    // Regras do Zod (conteúdo) e do schema JSON da rota (tamanho, enumeração, tipo).
    const cases: Array<[TorresInspectionInput, string[]]> = [
      [{ plate: "ABC-12345678", clientEmail: "sem-arroba" }, ["clientEmail", "plate"]],
      [{ inspectionDate: "2026-02-30", manufactureYear: 1800 }, ["inspectionDate", "manufactureYear"]],
      [{ clientDocument: "9".repeat(41) }, ["clientDocument"]],
      [{ situation: "NOVO" }, ["situation"]],
    ];
    for (const [input, fields] of cases) {
      for (const write of [api.createInspection(input), api.updateInspection(id, { rowVersion: 1, ...input })]) {
        const error = await failure(write);
        expect(error).toMatchObject({ kind: "validation", status: 400, code: "VALIDATION_ERROR" });
        expect([...error.invalidFields].sort(), JSON.stringify(input)).toEqual(fields);
        for (const value of Object.values(input)) expect(JSON.stringify(error.details)).not.toContain(String(value));
      }
    }
    const typed = await failure(api.updateInspection(id, { rowVersion: 1, mileage: "1000" } as never));
    expect(typed.details).toEqual([{ location: "body", path: "/mileage", rule: "type", message: "deve ser do tipo integer ou null" }]);
    expect((await api.listInspections()).items).toHaveLength(1);
    expect(await api.getInspection(id)).toMatchObject({ clientName: "Original", rowVersion: 1 });
  });

  it("422: tipo inexistente ou de outra empresa", async () => {
    const { server, signIn } = await setup();
    server.person("a@x.test", { X: "SUPER_ADMIN" });
    const inspectionTypeId = server.activeType("Y");
    const { api } = await signIn("a@x.test");
    const { id } = await api.createInspection({ clientName: "Ana" });
    for (const write of [api.createInspection({ inspectionTypeId }), api.updateInspection(id, { rowVersion: 1, inspectionTypeId })]) {
      expect(await failure(write)).toMatchObject({ status: 422, code: "INSPECTION_TYPE_UNAVAILABLE" });
    }
    expect((await api.listInspections()).page.total).toBe(1);
  });

  it("401 sem sessão válida, 409 da sessão de outra aba e 403 sem CSRF; nada gravado", async () => {
    const { server, send, signIn } = await setup();
    server.person("a@x.test", { X: "SUPER_ADMIN" });
    const tab = await signIn("a@x.test");
    const other = await signIn("a@x.test");
    const as = (cookie: string, sessionId: string) =>
      createTorresVistoriaApi(createTorresApiClient({ baseUrl: "", fetch: send(cookie), session: () => ({ id: sessionId, isCurrent: () => true }) }));
    expect(await failure(as(tab.cookie, other.session.id).createInspection({ clientName: "Não" }))).toMatchObject({ kind: "session_changed", status: 409, code: "SESSION_MISMATCH" });

    const withoutCsrf = createTorresVistoriaApi(
      createTorresApiClient({
        baseUrl: "",
        fetch: (url, init) => {
          const { "X-Torres-Request": _csrf, ...headers } = init.headers as Record<string, string>;
          return send(tab.cookie)(url, { ...init, headers });
        },
        session: () => tab.session,
      }),
    );
    expect(await failure(withoutCsrf.createInspection({ clientName: "Não" }))).toMatchObject({ kind: "forbidden", status: 403 });

    await tab.logout();
    expect(await failure(tab.api.createInspection({ clientName: "Não" }))).toMatchObject({ kind: "unauthorized", status: 401 });
    expect((await other.api.listInspections()).page.total).toBe(0);
  });

  it("500: mensagem genérica; o log do servidor não tem dados pessoais", async () => {
    const { server, signIn } = await setup();
    server.person("a@x.test", { X: "INSPECTOR" });
    const { api } = await signIn("a@x.test");
    const { id } = await api.createInspection(CONTENT);
    await failure(api.updateInspection(id, { ...CONTENT, rowVersion: 9 }));
    await failure(api.createInspection({ ...CONTENT, plate: "%%%" }));
    server.state.failing = true;
    for (const write of [api.createInspection(CONTENT), api.updateInspection(id, { ...CONTENT, rowVersion: 1 })]) {
      expect(await failure(write)).toMatchObject({ kind: "server", status: 500, code: "INTERNAL_ERROR", details: [] });
    }
    const logs = server.logs.join("");
    expect(logs).toContain("request completed");
    for (const value of [CONTENT.clientName, CONTENT.clientDocument, CONTENT.clientPhone, CONTENT.clientEmail, CONTENT.chassis, CONTENT.plate]) expect(logs).not.toContain(value);
  });
});
