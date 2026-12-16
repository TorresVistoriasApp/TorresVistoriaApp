import { afterEach, describe, expect, it, vi } from "vitest";
import { createTorresApiClient, CSRF_HEADER, type FetchLike } from "@/infra/torres-api/http-client";
import { isTorresApiError, TorresApiError } from "@/infra/torres-api/errors";
import { onTorresSessionMismatch } from "@/infra/torres-api/session-binding";
import { AppError, getErrorMessage } from "@/core/errors/app-error";

/**
 * P1.4.2 — cliente HTTP central da API própria, com `fetch` simulado (sem rede).
 */

type Call = { url: string; init: RequestInit };

function mockFetch(responder: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = vi.fn<FetchLike>(async (url, init) => {
    const call = { url, init };
    calls.push(call);
    return responder(call);
  });
  return { fetch, calls };
}

const jsonResponse = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });

const errorEnvelope = (code: string, message: string, extra: Record<string, unknown> = {}) => ({
  error: { code, message, requestId: "req-123", ...extra },
});

const SESSION_ID = "44444444-4444-4444-8444-444444444444";
/** Sessão aberta nesta aba (as regras do vínculo estão em "sessão da aba"). */
const session = () => ({ id: SESSION_ID, isCurrent: () => true });
const headersOf = (call: Call) => call.init.headers as Record<string, string>;
const identity = (body: unknown) => body;

async function caught(promise: Promise<unknown>): Promise<TorresApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TorresApiError);
    return error as TorresApiError;
  }
  throw new Error("deveria ter lançado");
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("URL e prefixo", () => {
  it("mesma origem: caminho relativo com /api/v1", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(200, { ok: true }));
    const client = createTorresApiClient({ session, baseUrl: "", fetch });
    await client.request("GET", "/vistoria/session", { parse: identity });
    expect(calls[0]!.url).toBe("/api/v1/vistoria/session");
    expect(client.url("/vistoria/auth/login")).toBe("/api/v1/vistoria/auth/login");
  });

  it("origem configurada: origem + /api/v1 + caminho", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(200, {}));
    await createTorresApiClient({ session, baseUrl: "https://api.exemplo.test", fetch }).request("GET", "/vistoria/session", { parse: identity });
    expect(calls[0]!.url).toBe("https://api.exemplo.test/api/v1/vistoria/session");
  });

  it.each([["vistoria/session"], ["/vistoria/session?x=1"], ["//evil.test/x"], ["/../health"], ["https://evil.test/api"], ["/vistoria#x"]])(
    "caminho %j recusado antes de qualquer requisição",
    async (path) => {
      const { fetch } = mockFetch(() => jsonResponse(200, {}));
      const client = createTorresApiClient({ session, baseUrl: "", fetch });
      await expect(client.request("GET", path, { parse: identity })).rejects.toThrow(TypeError);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("sem fetch injetado usa o fetch global no momento da chamada", async () => {
    const global = vi.fn(async () => jsonResponse(200, { a: 1 }));
    vi.stubGlobal("fetch", global);
    const client = createTorresApiClient({ session, baseUrl: "" });
    expect(await client.request("GET", "/x", { parse: identity })).toEqual({ a: 1 });
    expect(global).toHaveBeenCalledOnce();
  });
});

describe("cookies, cache e cabeçalhos", () => {
  it("GET: credentials include, no-store, redirect recusado, sem CSRF nem Content-Type, sem corpo", async () => {
    const { fetch, calls } = mockFetch(() => jsonResponse(200, {}));
    await createTorresApiClient({ session, baseUrl: "", fetch }).request("GET", "/vistoria/session", { parse: identity });
    const init = calls[0]!.init;
    expect(init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store", redirect: "error" });
    expect(init.body).toBeUndefined();
    expect(headersOf(calls[0]!)).toEqual({ Accept: "application/json", "X-Torres-Session": SESSION_ID });
  });

  it.each([["POST"], ["PUT"], ["PATCH"], ["DELETE"]] as const)("%s: X-Torres-Request: 1 e Content-Type JSON; corpo {} quando ausente", async (method) => {
    const { fetch, calls } = mockFetch(() => new Response(null, { status: 204 }));
    await createTorresApiClient({ session, baseUrl: "", fetch }).request(method, "/x");
    expect(headersOf(calls[0]!)).toEqual({ Accept: "application/json", "Content-Type": "application/json", [CSRF_HEADER]: "1", "X-Torres-Session": SESSION_ID });
    expect(calls[0]!.init.body).toBe("{}");
    expect(calls[0]!.init.credentials).toBe("include");
  });

  it("nunca define Origin, Cookie, Authorization ou Sec-Fetch-* (são do navegador)", async () => {
    const { fetch, calls } = mockFetch(() => new Response(null, { status: 204 }));
    await createTorresApiClient({ session, baseUrl: "", fetch }).request("POST", "/x", { body: { a: 1 } });
    const names = Object.keys(headersOf(calls[0]!)).map((name) => name.toLowerCase());
    for (const forbidden of ["origin", "cookie", "authorization", "sec-fetch-site", "referer"]) expect(names).not.toContain(forbidden);
  });

  it("GET com corpo é recusado", async () => {
    const { fetch } = mockFetch(() => jsonResponse(200, {}));
    await expect(createTorresApiClient({ session, baseUrl: "", fetch }).request("GET", "/x", { body: {} })).rejects.toThrow(TypeError);
  });

  it("não grava nada em localStorage/sessionStorage", async () => {
    const storage = { setItem: vi.fn(), getItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("sessionStorage", storage);
    const { fetch } = mockFetch(() => jsonResponse(200, { authenticated: true }, { "set-cookie": "torres_vistoria_sid=x; HttpOnly" }));
    await createTorresApiClient({ session, baseUrl: "", fetch }).request("POST", "/x", { body: {}, parse: identity });
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.getItem).not.toHaveBeenCalled();
  });
});

describe("respostas de sucesso", () => {
  it("2xx JSON passa pelo parser; 204 → undefined", async () => {
    const { fetch } = mockFetch(({ init }) => (init.method === "GET" ? jsonResponse(200, { n: 1 }) : new Response(null, { status: 204 })));
    const client = createTorresApiClient({ session, baseUrl: "", fetch });
    expect(await client.request("GET", "/x", { parse: (b) => (b as { n: number }).n + 1 })).toBe(2);
    expect(await client.request("POST", "/x")).toBeUndefined();
  });

  it.each([
    ["parser recusa", jsonResponse(200, { inesperado: true }), () => { throw new Error("fora do contrato"); }],
    ["sem JSON", new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }), identity],
    ["JSON quebrado", new Response("{", { status: 200, headers: { "content-type": "application/json" } }), identity],
    ["204 quando se esperava corpo", new Response(null, { status: 204 }), identity],
  ])("%s → invalid_response", async (_label, response, parse) => {
    const { fetch } = mockFetch(() => response);
    const error = await caught(createTorresApiClient({ session, baseUrl: "", fetch }).request("GET", "/x", { parse }));
    expect(error.kind).toBe("invalid_response");
    expect(error.code).toBe("INVALID_RESPONSE");
  });

  it("2xx com corpo sem parser declarado → invalid_response (nunca devolve corpo não validado)", async () => {
    const { fetch } = mockFetch(() => jsonResponse(200, { segredo: "x" }));
    expect((await caught(createTorresApiClient({ session, baseUrl: "", fetch }).request("POST", "/x"))).kind).toBe("invalid_response");
  });
});

describe("erros HTTP tipados", () => {
  it.each([
    [400, "validation", "VALIDATION_ERROR"],
    [401, "unauthorized", "INVALID_CREDENTIALS"],
    [403, "forbidden", "FORBIDDEN"],
    [404, "not_found", "TENANT_NOT_SELECTABLE"],
    [409, "http", "CONFLICT"],
    [500, "server", "INTERNAL_ERROR"],
    [503, "unavailable", "SERVICE_UNAVAILABLE"],
  ])("%i → kind %s com código, mensagem e requestId do envelope", async (status, kind, code) => {
    const { fetch } = mockFetch(() => jsonResponse(status, errorEnvelope(code, "Mensagem do servidor.")));
    const error = await caught(createTorresApiClient({ session, baseUrl: "", fetch }).request("GET", "/vistoria/session", { parse: identity }));
    expect(error).toMatchObject({ kind, status, code, message: "Mensagem do servidor.", requestId: "req-123", path: "/vistoria/session" });
    expect(error).toBeInstanceOf(AppError);
    expect(isTorresApiError(error)).toBe(true);
    expect(getErrorMessage(error)).toBe("Mensagem do servidor.");
  });

  it("429: Retry-After do cabeçalho tem prioridade; sem cabeçalho usa details.retryAfterSeconds", async () => {
    const body = errorEnvelope("RATE_LIMITED", "Muitas requisições.", { details: { retryAfterSeconds: 90 } });
    const withHeader = mockFetch(() => jsonResponse(429, body, { "retry-after": "62" }));
    expect(await caught(createTorresApiClient({ session, baseUrl: "", fetch: withHeader.fetch }).request("POST", "/x"))).toMatchObject({
      kind: "rate_limited",
      status: 429,
      code: "RATE_LIMITED",
      retryAfterSeconds: 62,
    });
    const withoutHeader = mockFetch(() => jsonResponse(429, body));
    expect((await caught(createTorresApiClient({ session, baseUrl: "", fetch: withoutHeader.fetch }).request("POST", "/x"))).retryAfterSeconds).toBe(90);
    const nothing = mockFetch(() => new Response("", { status: 429 }));
    expect((await caught(createTorresApiClient({ session, baseUrl: "", fetch: nothing.fetch }).request("POST", "/x"))).retryAfterSeconds).toBeNull();
  });

  it("503 com Retry-After também é lido", async () => {
    const { fetch } = mockFetch(() => jsonResponse(503, errorEnvelope("SERVICE_UNAVAILABLE", "Indisponível."), { "retry-after": "5" }));
    expect(await caught(createTorresApiClient({ session, baseUrl: "", fetch }).request("GET", "/x", { parse: identity }))).toMatchObject({
      kind: "unavailable",
      retryAfterSeconds: 5,
    });
  });

  it("corpo fora do envelope (HTML de proxy, texto) → mensagem padrão, código HTTP_<status>, requestId do cabeçalho", async () => {
    const { fetch } = mockFetch(
      () => new Response("<html>Bad Gateway com detalhes internos</html>", { status: 502, headers: { "content-type": "text/html", "x-request-id": "rid-9" } }),
    );
    const error = await caught(createTorresApiClient({ session, baseUrl: "", fetch }).request("GET", "/x", { parse: identity }));
    expect(error).toMatchObject({ kind: "server", status: 502, code: "HTTP_502", requestId: "rid-9" });
    expect(error.message).not.toContain("detalhes internos");
  });
});

describe("falha de rede e cancelamento", () => {
  it("fetch rejeitado → kind network (status null), NUNCA sucesso nem 401", async () => {
    const { fetch } = mockFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    const error = await caught(createTorresApiClient({ session, baseUrl: "", fetch }).request("POST", "/vistoria/auth/logout", { body: {} }));
    expect(error).toMatchObject({ kind: "network", status: null, code: "NETWORK_ERROR" });
  });

  it("sinal abortado → kind aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const { fetch } = mockFetch(() => {
      throw new DOMException("The operation was aborted.", "AbortError");
    });
    const error = await caught(createTorresApiClient({ session, baseUrl: "", fetch }).request("GET", "/x", { parse: identity, signal: controller.signal }));
    expect(error.kind).toBe("aborted");
  });
});

describe("sem vazamento de dados sensíveis", () => {
  it("erro não carrega corpo da requisição, cookies, cabeçalhos nem corpo bruto da resposta", async () => {
    const password = "senha-super-secreta-777";
    const email = "pessoa.real@exemplo.test";
    const { fetch } = mockFetch(() =>
      jsonResponse(401, errorEnvelope("INVALID_CREDENTIALS", "E-mail ou senha inválidos.", { details: { eco: email } }), {
        "set-cookie": "torres_vistoria_sid=TOKENSECRETO; HttpOnly",
      }),
    );
    const error = await caught(createTorresApiClient({ session, baseUrl: "", fetch }).request("POST", "/vistoria/auth/login", { body: { email, password } }));
    const dump = JSON.stringify(error) + String(error) + error.message + error.stack + JSON.stringify(Object.entries(error));
    for (const secret of [password, email, "TOKENSECRETO"]) expect(dump).not.toContain(secret);
  });

  it("o cliente não escreve no console", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    const { fetch } = mockFetch(() => {
      throw new TypeError("Failed to fetch");
    });
    await caught(createTorresApiClient({ session, baseUrl: "", fetch }).request("POST", "/x", { body: { password: "x" } }));
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    spies.forEach((spy) => spy.mockRestore());
  });
});

describe("sessão da aba", () => {
  const ok = () => jsonResponse(200, { dado: 1 });

  it("sem sessão aberta: dado de negócio nem sai; descobrir ou criar a sessão sai sem declará-la", async () => {
    const { fetch, calls } = mockFetch(ok);
    const client = createTorresApiClient({ baseUrl: "", fetch, session: () => null });
    expect(await caught(client.request("GET", "/x", { parse: identity }))).toMatchObject({ kind: "session_changed", status: null });
    expect(fetch).not.toHaveBeenCalled();
    await client.request("GET", "/x", { parse: identity, session: "none" });
    await client.request("GET", "/x", { parse: identity, session: "declared" });
    for (const call of calls) expect(headersOf(call)).not.toHaveProperty("X-Torres-Session");
  });

  it("`none` nunca declara a sessão, mesmo aberta: senão a aba não conseguiria descobrir a nova", async () => {
    const { fetch, calls } = mockFetch(ok);
    await createTorresApiClient({ baseUrl: "", fetch, session }).request("GET", "/x", { parse: identity, session: "none" });
    expect(headersOf(calls[0]!)).not.toHaveProperty("X-Torres-Session");
  });

  it.each([
    ["sucesso", ok],
    ["204", () => new Response(null, { status: 204 })],
    ["erro do servidor", () => jsonResponse(403, errorEnvelope("FORBIDDEN", "Detalhe da sessão anterior"))],
    ["falha de rede", () => { throw new TypeError("Failed to fetch"); }],
  ])("resposta atrasada (%s) de uma sessão que já mudou: descartada, sem dado nem erro da anterior", async (_label, respond) => {
    let current = true;
    const { fetch } = mockFetch(() => {
      current = false;
      return respond();
    });
    const client = createTorresApiClient({ baseUrl: "", fetch, session: () => ({ id: SESSION_ID, isCurrent: () => current }) });
    const error = await caught(client.request("POST", "/x", { parse: identity }));
    expect(error).toMatchObject({ kind: "session_changed" });
    expect(error.message).not.toContain("anterior");
  });

  it("409 SESSION_MISMATCH: avisa quem controla a sessão; outro 409 não", async () => {
    const listener = vi.fn();
    const stop = onTorresSessionMismatch(listener);
    const request = (code: string) =>
      caught(createTorresApiClient({ baseUrl: "", session, fetch: mockFetch(() => jsonResponse(409, errorEnvelope(code, "x"))).fetch }).request("POST", "/x"));
    expect((await request("SESSION_IS_CURRENT")).kind).toBe("http");
    expect(listener).not.toHaveBeenCalled();
    expect((await request("SESSION_MISMATCH")).kind).toBe("session_changed");
    expect(listener).toHaveBeenCalledTimes(1);
    stop();
  });
});
