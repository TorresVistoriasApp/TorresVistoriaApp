import { inspect } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TorresApiError } from "@/infra/torres-api/errors";
import { createTorresApiClient, type FetchLike } from "@/infra/torres-api/http-client";
import {
  createTorresVistoriaApi,
  INSPECTION_CONTENT_FIELDS,
  INSPECTION_MAX_ROW_VERSION,
  type TorresInspection,
  type TorresInspectionInput,
} from "@/infra/torres-api/vistoria-api";
import { CREATE_FIELDS, ROW_VERSION_LIMITS } from "../../../server/src/modules/vistoria/inspections/inspection-input";

/** P1.6.4.1 — criação e edição de vistoria no cliente da API Torres, com `fetch` simulado. */

const ID = "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const OTHER_ID = "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c";
const SESSION_ID = "44444444-4444-4444-8444-444444444444";
const CONTENT = {
  inspectionTypeId: OTHER_ID,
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
} satisfies Required<TorresInspectionInput>;
const SAVED: TorresInspection = {
  ...CONTENT,
  inspectionTime: "09:30:00",
  id: ID,
  number: 7,
  status: "DRAFT",
  responsibleAccountId: OTHER_ID,
  createdByAccountId: OTHER_ID,
  rowVersion: 1,
  createdAt: "2026-12-08T12:00:00.000Z",
  updatedAt: "2026-12-08T12:00:00.000Z",
};

function setup(status: number, body: unknown, { current = () => true }: { current?: () => boolean } = {}) {
  const fetch = vi.fn<FetchLike>(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  const client = createTorresApiClient({ baseUrl: "", fetch, session: () => ({ id: SESSION_ID, isCurrent: current }) });
  const sent = () => JSON.parse(fetch.mock.calls[0]![1].body as string) as Record<string, unknown>;
  return { api: createTorresVistoriaApi(client), fetch, sent };
}
const failure = async (promise: Promise<unknown>): Promise<TorresApiError> => {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(TorresApiError);
  return error as TorresApiError;
};
const envelope = (code: string, details?: unknown) => ({ error: { code, message: "Mensagem do servidor.", requestId: "r1", ...(details === undefined ? {} : { details }) } });

afterEach(() => vi.restoreAllMocks());

it("os campos aceitos e o limite da versão são os do backend", () => {
  expect(INSPECTION_CONTENT_FIELDS).toEqual(CREATE_FIELDS);
  expect(INSPECTION_MAX_ROW_VERSION).toBe(ROW_VERSION_LIMITS.max);
});

describe("createInspection", () => {
  it("POST com os 20 campos, CSRF e sessão declarada; 201 devolve a vistoria completa", async () => {
    const { api, fetch, sent } = setup(201, SAVED);
    const created = await api.createInspection(CONTENT);
    expect(created).toEqual(SAVED);
    expect(Object.keys(created)).toHaveLength(28);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/v1/vistoria/inspections");
    expect(init).toMatchObject({ method: "POST", credentials: "include", cache: "no-store" });
    expect(init.headers).toMatchObject({ "Content-Type": "application/json", "X-Torres-Request": "1", "X-Torres-Session": SESSION_ID });
    expect(sent()).toEqual(CONTENT);
  });

  it("ausente e undefined não são enviados; null, zero e texto vazio são", async () => {
    const { api, sent } = setup(201, SAVED);
    await api.createInspection({ clientName: "Ana", plate: undefined, chassis: null, mileage: 0, location: "" });
    expect(sent()).toEqual({ clientName: "Ana", chassis: null, mileage: 0, location: "" });
  });

  it("sem resposta: uma única requisição, nunca repetida", async () => {
    const fetch = vi.fn<FetchLike>(async () => {
      throw new TypeError("Failed to fetch");
    });
    const api = createTorresVistoriaApi(createTorresApiClient({ baseUrl: "", fetch, session: () => ({ id: SESSION_ID, isCurrent: () => true }) }));
    expect(await failure(api.createInspection({ clientName: "Ana" }))).toMatchObject({ kind: "network", status: null });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("updateInspection", () => {
  it("PATCH só com rowVersion e os campos informados; null limpa; 200 devolve a versão nova", async () => {
    const saved = { ...SAVED, clientPhone: null, rowVersion: 4 };
    const { api, fetch, sent } = setup(200, saved);
    expect(await api.updateInspection(ID, { rowVersion: 3, clientPhone: null, mileage: 10, brand: undefined })).toEqual(saved);
    expect(fetch.mock.calls[0]![0]).toBe(`/api/v1/vistoria/inspections/${ID}`);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "PATCH" });
    expect(sent()).toEqual({ rowVersion: 3, clientPhone: null, mileage: 10 });
  });

  it.each([{ rowVersion: 0 }, { rowVersion: 1.5 }, { rowVersion: Number.NaN }, { rowVersion: "1" }, { rowVersion: 2_147_483_648 }, {}])(
    "versão ausente ou inválida (%j) → RangeError sem requisição",
    async (version) => {
      const { api, fetch } = setup(200, SAVED);
      await expect(api.updateInspection(ID, { clientName: "Ana", ...version } as never)).rejects.toBeInstanceOf(RangeError);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("nenhum campo a mudar → RangeError; id impossível → not_found; ambos sem requisição", async () => {
    const { api, fetch } = setup(200, SAVED);
    await expect(api.updateInspection(ID, { rowVersion: 1, clientName: undefined })).rejects.toBeInstanceOf(RangeError);
    expect((await failure(api.updateInspection("../session", { rowVersion: 1, clientName: "Ana" }))).kind).toBe("not_found");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("resposta de outra vistoria → invalid_response", async () => {
    const { api } = setup(200, { ...SAVED, id: OTHER_ID });
    expect((await failure(api.updateInspection(ID, { rowVersion: 1, clientName: "Ana" }))).kind).toBe("invalid_response");
  });
});

/** As duas escritas, para as regras comuns. */
const WRITES = [
  ["criação", (api: ReturnType<typeof createTorresVistoriaApi>, input: TorresInspectionInput) => api.createInspection(input)],
  ["edição", (api: ReturnType<typeof createTorresVistoriaApi>, input: TorresInspectionInput) => api.updateInspection(ID, { rowVersion: 1, ...input })],
] as const;

describe.each(WRITES)("%s: regras comuns", (_name, write) => {
  it.each(["tenantId", "accountId", "membershipId", "responsibleAccountId", "createdByAccountId", "id", "number", "status", "createdAt", "deletedAt", "opinion"])(
    "campo controlado pelo servidor ou desconhecido (%s) → TypeError sem requisição e sem o valor",
    async (name) => {
      const { api, fetch } = setup(200, SAVED);
      const error = await write(api, { clientName: "Ana", [name]: "valor-secreto" } as never).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(TypeError);
      expect((error as Error).message).toContain(name);
      expect((error as Error).message).not.toContain("valor-secreto");
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    [400, "VALIDATION_ERROR", "validation"],
    [401, "UNAUTHORIZED", "unauthorized"],
    [403, "FORBIDDEN", "forbidden"],
    [404, "INSPECTION_NOT_FOUND", "not_found"],
    [409, "INSPECTION_VERSION_CONFLICT", "http"],
    [409, "INSPECTION_INVALID_STATE", "http"],
    [409, "SESSION_MISMATCH", "session_changed"],
    [422, "INSPECTION_TYPE_UNAVAILABLE", "http"],
    [500, "INTERNAL_ERROR", "server"],
    [503, "SERVICE_UNAVAILABLE", "unavailable"],
  ] as const)("HTTP %i %s → %s, com código e mensagem, sem repetir", async (status, code, kind) => {
    const { api, fetch } = setup(status, envelope(code));
    const error = await failure(write(api, { clientName: "Ana" }));
    expect(error).toMatchObject({ kind, status, code, message: "Mensagem do servidor.", requestId: "r1", details: [], invalidFields: [] });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("400: detalhes preservados e campos recusados, sem repetição", async () => {
    const details = [
      { location: "body", path: "/plate", rule: "custom", message: "deve ter de 1 a 10 letras ou dígitos" },
      { location: "body", path: "/plate", rule: "maxLength", message: "must NOT have more than 20 characters" },
      { location: "body", path: "/clientEmail", rule: "custom", message: "deve ser um e-mail válido" },
      { location: "body", path: "/", rule: "propertyNames", message: "property name must be valid" },
      { location: "headers", path: "/x", rule: "type", message: "deve ser do tipo string" },
    ];
    const { api } = setup(400, envelope("VALIDATION_ERROR", details));
    const error = await failure(write(api, { plate: "ABCDEFGHIJK" }));
    expect(error.details).toEqual(details);
    expect(error.invalidFields).toEqual(["plate", "clientEmail"]);
  });

  it.each([
    ["objeto", { eco: "ana@sigilo.test" }],
    ["texto", "ana@sigilo.test"],
    ["itens fora do formato", [null, "ana@sigilo.test", { path: "/plate" }, { location: "body", path: "ana@sigilo.test", rule: "x", message: "y" }]],
  ])("details inesperado (%s) → descartado", async (_label, details) => {
    const { api } = setup(400, envelope("VALIDATION_ERROR", details));
    const error = await failure(write(api, { clientName: "Ana" }));
    expect(error.details).toEqual([]);
    expect(inspect(error)).not.toContain("sigilo");
  });

  it("item com campo extra: só as quatro chaves conhecidas ficam", async () => {
    const item = { location: "body", path: "/clientEmail", rule: "custom", message: "inválido" };
    const { api } = setup(400, envelope("VALIDATION_ERROR", [{ ...item, value: "ana@sigilo.test" }]));
    expect((await failure(write(api, { clientName: "Ana" }))).details).toEqual([item]);
  });

  it("nada no console, e o erro não carrega nenhum valor enviado", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    for (const status of [400, 409, 500]) {
      const { api } = setup(status, envelope("QUALQUER", [{ location: "body", path: "/clientDocument", rule: "custom", message: "inválido" }]));
      const error = await failure(write(api, CONTENT));
      const dump = inspect(error, { depth: 5, showHidden: true }) + JSON.stringify(error) + String(error.stack);
      for (const value of [CONTENT.clientName, CONTENT.clientDocument, CONTENT.clientPhone, CONTENT.clientEmail, CONTENT.chassis]) expect(dump).not.toContain(value);
      expect(JSON.stringify(error)).not.toContain("clientDocument");
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("sem sessão atual nem sai; se ela mudar durante o envio, a resposta é descartada", async () => {
    const closed = setup(200, SAVED, { current: () => false });
    expect((await failure(write(closed.api, { clientName: "Ana" }))).kind).toBe("session_changed");
    expect(closed.fetch).not.toHaveBeenCalled();

    let current = true;
    const { api, fetch } = setup(200, SAVED, { current: () => current });
    const pending = write(api, { clientName: "Ana" });
    current = false;
    expect((await failure(pending)).kind).toBe("session_changed");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("resposta incompleta → invalid_response", async () => {
    const { rowVersion: _rowVersion, ...incomplete } = SAVED;
    const { api } = setup(200, incomplete);
    expect((await failure(write(api, { clientName: "Ana" }))).kind).toBe("invalid_response");
  });
});
