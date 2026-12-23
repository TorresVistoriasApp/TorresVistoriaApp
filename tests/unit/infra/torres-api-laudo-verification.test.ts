import { describe, expect, it, vi } from "vitest";
import { VERIFICATION_CODE_PATTERN } from "../../../server/src/modules/vistoria/laudos/laudo-requirements.ts";
import { LAUDO_INTEGRITY_STATES } from "../../../server/src/modules/laudo-verification/laudo-verification-service.ts";
import { createTorresApiClient, type FetchLike } from "@/infra/torres-api/http-client";
import {
  createTorresLaudoVerificationApi,
  TORRES_LAUDO_INTEGRITY_STATES,
  TORRES_VERIFICATION_CODE_PATTERN,
  torresLaudoVerificationSchema,
} from "@/infra/torres-api/laudo-verification-api";
import { EXPECTED_SESSION_HEADER } from "@/infra/torres-api";

/** P1.7.4 — cliente da validação pública do laudo (contrato do backend), com `fetch` simulado. */

const CODE = "TV-K7M2-9XQH-4NWP";
const FOUND = {
  valid: true,
  laudoNumber: "TV-2026-000148",
  issuedAt: "2026-12-20T13:45:00.000Z",
  companyName: "Vistorias Alfa",
  inspectionDate: "2026-12-19",
  integrity: "OK",
} as const;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function setup(respond: (url: string, init: RequestInit) => Response | Promise<Response>, session: { id: string; isCurrent: () => boolean } | null = null) {
  const fetch = vi.fn<FetchLike>(async (url, init) => respond(url, init));
  const client = createTorresApiClient({ baseUrl: "", fetch, upload: null, session: () => session });
  return { api: createTorresLaudoVerificationApi(client), fetch };
}

describe("validação pública do laudo: cliente", () => {
  it("o padrão do código e os estados de integridade são os do servidor", () => {
    expect(TORRES_VERIFICATION_CODE_PATTERN.source).toBe(VERIFICATION_CODE_PATTERN.source);
    expect(TORRES_VERIFICATION_CODE_PATTERN.flags).toBe(VERIFICATION_CODE_PATTERN.flags);
    expect([...TORRES_LAUDO_INTEGRITY_STATES]).toEqual([...LAUDO_INTEGRITY_STATES]);
  });

  it("GET sem sessão: caminho com o código, sem query, sem corpo, sem CSRF e sem declarar a sessão (mesmo com uma aberta)", async () => {
    const { api, fetch } = setup(() => json(FOUND), { id: "sessao-da-aba", isCurrent: () => true });
    expect(await api.validateLaudo(CODE)).toEqual(FOUND);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`/api/v1/vistoria/public/laudos/${CODE}`);
    expect(init.method).toBe("GET");
    expect(init.body).toBeUndefined();
    expect(init.headers).not.toHaveProperty(EXPECTED_SESSION_HEADER);
    expect(init.headers).not.toHaveProperty("X-Torres-Request");
    expect(init).toMatchObject({ cache: "no-store", redirect: "error" });
  });

  it("sessão desta aba encerrada ou trocada não impede a consulta (rota pública)", async () => {
    const { api } = setup(() => json({ valid: false }), { id: "antiga", isCurrent: () => false });
    expect(await api.validateLaudo(CODE)).toEqual({ valid: false });
    const { api: noSession } = setup(() => json({ valid: false }), null);
    expect(await noSession.validateLaudo(CODE)).toEqual({ valid: false });
  });

  it("código fora do formato: { valid: false } sem sair do aparelho (a mesma resposta do servidor)", async () => {
    const { api, fetch } = setup(() => json(FOUND));
    for (const code of ["", "tv-k7m2-9xqh-4nwp", "TV-K7M2-9XQH-4NW", "TV-K7M0-9XQH-4NWP", "../session", "TV-K7M2-9XQH-4NWP?x=1", " TV-K7M2-9XQH-4NWP"]) {
      expect(await api.validateLaudo(code), JSON.stringify(code)).toEqual({ valid: false });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("os três estados de integridade e o nome da empresa ausente são aceitos", async () => {
    for (const integrity of TORRES_LAUDO_INTEGRITY_STATES) {
      expect(await setup(() => json({ ...FOUND, integrity })).api.validateLaudo(CODE)).toMatchObject({ integrity });
    }
    expect(await setup(() => json({ ...FOUND, companyName: null, inspectionDate: null })).api.validateLaudo(CODE)).toMatchObject({ companyName: null, inspectionDate: null });
  });

  it("resposta fora do contrato (campo a mais, tipo errado, estado desconhecido) → invalid_response, nunca um laudo", async () => {
    const bodies: unknown[] = [
      { ...FOUND, clientName: "Fulano" },
      { ...FOUND, objectKey: "tenants/x" },
      { ...FOUND, sha256: "a".repeat(64) },
      { valid: false, laudoNumber: FOUND.laudoNumber },
      { ...FOUND, integrity: "PARCIAL" },
      { ...FOUND, laudoNumber: "123" },
      { ...FOUND, issuedAt: "ontem" },
      { ...FOUND, inspectionDate: "19/12/2026" },
      { ...FOUND, valid: "true" },
      { valid: true },
      [],
      null,
    ];
    for (const body of bodies) {
      expect(torresLaudoVerificationSchema.safeParse(body).success, JSON.stringify(body)).toBe(false);
      await expect(setup(() => json(body)).api.validateLaudo(CODE), JSON.stringify(body)).rejects.toMatchObject({ kind: "invalid_response" });
    }
  });

  it("erros viram TorresApiError (limite com espera, indisponível, servidor, rede), nunca 'não encontrado'", async () => {
    const limited = setup(() => json({ error: { code: "RATE_LIMITED", message: "Muitas requisições.", requestId: "r1", details: { retryAfterSeconds: 42 } } }, 429, { "retry-after": "42" }));
    await expect(limited.api.validateLaudo(CODE)).rejects.toMatchObject({ kind: "rate_limited", retryAfterSeconds: 42 });
    await expect(setup(() => json({ error: { code: "SERVICE_UNAVAILABLE", message: "Indisponível.", requestId: "r2" } }, 503)).api.validateLaudo(CODE)).rejects.toMatchObject({
      kind: "unavailable",
    });
    await expect(setup(() => json({ error: { code: "INTERNAL", message: "Erro.", requestId: "r3" } }, 500)).api.validateLaudo(CODE)).rejects.toMatchObject({ kind: "server" });
    await expect(
      setup(() => {
        throw new TypeError("failed to fetch");
      }).api.validateLaudo(CODE),
    ).rejects.toMatchObject({ kind: "network" });
  });

  it("cancelamento pelo signal vira 'aborted'", async () => {
    const controller = new AbortController();
    const { api } = setup(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("cancelado", "AbortError")));
        }),
    );
    const pending = api.validateLaudo(CODE, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ kind: "aborted" });
  });
});
