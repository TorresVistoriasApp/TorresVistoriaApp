import { describe, expect, it, vi } from "vitest";
import { createTorresApiClient, type FetchLike } from "@/infra/torres-api/http-client";
import { createTorresAuthApi } from "@/infra/torres-api/auth-api";
import { TorresApiError } from "@/infra/torres-api/errors";

/** P1.4.2 — serviço de autenticação da API própria (contratos da P1.4.1), com `fetch` simulado. */

const TENANT = "3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b";
const SESSION = {
  authenticated: true,
  principalType: "TENANT_MEMBER",
  activeTenantId: TENANT,
  role: "INSPECTOR",
  tenantSelectionRequired: false,
  mfaVerified: false,
  idleExpiresAt: "2026-12-06T12:30:00.000Z",
  absoluteExpiresAt: "2026-12-07T00:00:00.000Z",
};

function setup(responder: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = vi.fn<FetchLike>(async (url, init) => {
    calls.push({ url, init });
    return responder(url, init);
  });
  const api = createTorresAuthApi(createTorresApiClient({ baseUrl: "", fetch }));
  return { api, calls, fetch };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const envelope = (code: string, message: string, details?: unknown) => ({ error: { code, message, requestId: "r1", ...(details ? { details } : {}) } });

async function rejection(promise: Promise<unknown>): Promise<TorresApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TorresApiError);
    return error as TorresApiError;
  }
  throw new Error("deveria ter lançado");
}

describe("login", () => {
  it("POST /api/v1/vistoria/auth/login com exatamente { email, password }, CSRF e cookies", async () => {
    const { api, calls } = setup(() => json(200, SESSION));
    const session = await api.login({ email: "Ana@Exemplo.test", password: " com espaços " });
    expect(session).toEqual(SESSION);
    expect(calls[0]!.url).toBe("/api/v1/vistoria/auth/login");
    expect(calls[0]!.init).toMatchObject({ method: "POST", credentials: "include" });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ email: "Ana@Exemplo.test", password: " com espaços " });
    expect(calls[0]!.init.headers).toMatchObject({ "Content-Type": "application/json", "X-Torres-Request": "1" });
  });

  it("campos extras passados por engano nunca são enviados", async () => {
    const { api, calls } = setup(() => json(200, SESSION));
    await api.login({ email: "a@b.c", password: "x", tenantId: TENANT, role: "SUPER_ADMIN" } as never);
    expect(Object.keys(JSON.parse(String(calls[0]!.init.body)))).toEqual(["email", "password"]);
  });

  it("seleção de empresa exigida e PLATFORM_ADMIN são aceitos pelo contrato", async () => {
    const multi = { ...SESSION, activeTenantId: null, role: null, tenantSelectionRequired: true };
    expect(await setup(() => json(200, multi)).api.login({ email: "a@b.c", password: "x" })).toEqual(multi);
    const admin = { ...SESSION, principalType: "PLATFORM_ADMIN", activeTenantId: null, role: null };
    expect(await setup(() => json(200, admin)).api.login({ email: "a@b.c", password: "x" })).toEqual(admin);
  });

  it("campos desconhecidos na resposta são descartados (nada além do contrato chega ao chamador)", async () => {
    const { api } = setup(() => json(200, { ...SESSION, token: "nao-devia-vir", accountId: "x" }));
    const session = await api.login({ email: "a@b.c", password: "x" });
    expect(session).not.toHaveProperty("token");
    expect(session).not.toHaveProperty("accountId");
  });

  it.each([
    ["authenticated false no login", { authenticated: false }],
    ["papel desconhecido", { ...SESSION, role: "MANAGER" }],
    ["tipo desconhecido", { ...SESSION, principalType: "CUSTOMER" }],
    ["data inválida", { ...SESSION, idleExpiresAt: "amanhã" }],
    ["empresa não UUID", { ...SESSION, activeTenantId: "empresa-1" }],
  ])("resposta 200 fora do contrato (%s) → invalid_response", async (_label, body) => {
    expect((await rejection(setup(() => json(200, body)).api.login({ email: "a@b.c", password: "x" }))).kind).toBe("invalid_response");
  });

  it("401 INVALID_CREDENTIALS → unauthorized com a mensagem genérica do backend", async () => {
    const { api } = setup(() => json(401, envelope("INVALID_CREDENTIALS", "E-mail ou senha inválidos.")));
    expect(await rejection(api.login({ email: "a@b.c", password: "x" }))).toMatchObject({
      kind: "unauthorized",
      code: "INVALID_CREDENTIALS",
      message: "E-mail ou senha inválidos.",
    });
  });

  it("403 (CSRF/origem recusada) → forbidden", async () => {
    const { api } = setup(() => json(403, envelope("FORBIDDEN", "Acesso negado.")));
    expect((await rejection(api.login({ email: "a@b.c", password: "x" }))).kind).toBe("forbidden");
  });

  it("429 → rate_limited com retryAfterSeconds do Retry-After", async () => {
    const { api } = setup(() => json(429, envelope("RATE_LIMITED", "Muitas requisições.", { retryAfterSeconds: 62 }), { "retry-after": "62" }));
    expect(await rejection(api.login({ email: "a@b.c", password: "x" }))).toMatchObject({ kind: "rate_limited", retryAfterSeconds: 62 });
  });

  it("503 → unavailable; rede → network", async () => {
    expect((await rejection(setup(() => json(503, envelope("SERVICE_UNAVAILABLE", "x"))).api.login({ email: "a@b.c", password: "x" }))).kind).toBe(
      "unavailable",
    );
    const offline = setup(() => {
      throw new TypeError("Failed to fetch");
    });
    expect((await rejection(offline.api.login({ email: "a@b.c", password: "x" }))).kind).toBe("network");
  });

  it("entrada não textual é recusada sem requisição", async () => {
    const { api, fetch } = setup(() => json(200, SESSION));
    await expect(api.login({ email: 1, password: "x" } as never)).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("a senha não aparece no erro", async () => {
    const { api } = setup(() => json(401, envelope("INVALID_CREDENTIALS", "E-mail ou senha inválidos.")));
    const error = await rejection(api.login({ email: "pessoa@exemplo.test", password: "senha-secreta-123" }));
    const dump = JSON.stringify(error) + error.message + error.stack;
    expect(dump).not.toContain("senha-secreta-123");
    expect(dump).not.toContain("pessoa@exemplo.test");
  });
});

describe("segundo fator (P1.5.3.6)", () => {
  it("login 200 mfaRequired → sem sessão; resposta incompleta → invalid_response", async () => {
    const body = { authenticated: false, mfaRequired: true, mfaExpiresAt: "2026-12-16T20:00:00.000Z" };
    const login = (response: unknown) => setup(() => json(200, response)).api.login({ email: "a@exemplo.test", password: "x" });
    expect(await login({ ...body, token: "nao-devia-vir" })).toEqual(body);
    expect((await rejection(login({ authenticated: false }))).kind).toBe("invalid_response");
    expect((await rejection(login({ ...body, mfaRequired: false }))).kind).toBe("invalid_response");
  });

  it.each([
    ["totp", { code: "123456" }],
    ["recovery_code", { recoveryCode: "123456" }],
  ] as const)("verifyMfa %s: POST auth/mfa/verify com exatamente um campo; o código nunca vai na URL", async (type, body) => {
    const { api, calls } = setup(() => json(200, { ...SESSION, mfaVerified: true }));
    expect(await api.verifyMfa({ type, code: "123456" })).toMatchObject({ authenticated: true, mfaVerified: true });
    expect(calls[0]!.url).toBe("/api/v1/vistoria/auth/mfa/verify");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual(body);
  });

  it("verifyMfa: só uma sessão completa é sucesso; 401 MFA_INVALID → unauthorized, sem o código no erro", async () => {
    expect((await rejection(setup(() => json(200, { authenticated: false })).api.verifyMfa({ type: "totp", code: "123456" }))).kind).toBe("invalid_response");
    const error = await rejection(setup(() => json(401, envelope("MFA_INVALID", "Código inválido."))).api.verifyMfa({ type: "totp", code: "918273" }));
    expect(error).toMatchObject({ kind: "unauthorized", code: "MFA_INVALID" });
    expect(JSON.stringify(error) + error.message + error.stack).not.toContain("918273");
  });

  it("elevateMfa sem sessão aberta nesta aba: nem sai do navegador", async () => {
    const { api, calls } = setup(() => json(200, {}));
    expect((await rejection(api.elevateMfa({ type: "totp", code: "123456" }))).kind).toBe("session_changed");
    expect(calls).toHaveLength(0);
  });
});

describe("getIdentity (P1.5.3.1)", () => {
  const ACCOUNT = { id: "33333333-3333-4333-8333-333333333333", email: "conta@exemplo.test", name: null };
  const TENANT = { id: "11111111-2222-4333-8444-555555555555", displayName: "Empresa", role: "INSPECTOR" };

  const SESSION = { id: "44444444-4444-4444-8444-444444444444" };

  it("GET /api/v1/vistoria/session/identity, só com o cookie; campos extras descartados", async () => {
    const { api, calls } = setup(() => json(200, { session: { ...SESSION, token: "x" }, account: { ...ACCOUNT, status: "active" }, tenant: TENANT }));
    expect(await api.getIdentity()).toEqual({ session: SESSION, account: ACCOUNT, tenant: TENANT });
    expect(calls[0]!.url).toBe("/api/v1/vistoria/session/identity");
    expect(calls[0]!.init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store" });
    expect(calls[0]!.init.body).toBeUndefined();
  });

  it.each([
    ["sem sessão", { account: ACCOUNT, tenant: null }],
    ["id de sessão inválido", { session: { id: "1" }, account: ACCOUNT, tenant: null }],
    ["sem conta", { session: SESSION, tenant: null }],
    ["nome ausente", { session: SESSION, account: { id: ACCOUNT.id, email: ACCOUNT.email }, tenant: null }],
    ["tenant ausente", { session: SESSION, account: ACCOUNT }],
    ["papel desconhecido", { session: SESSION, account: ACCOUNT, tenant: { ...TENANT, role: "MANAGER" } }],
  ])("%s → invalid_response", async (_label, body) => {
    expect((await rejection(setup(() => json(200, body)).api.getIdentity())).kind).toBe("invalid_response");
  });

  it("401 → unauthorized", async () => {
    expect((await rejection(setup(() => json(401, envelope("UNAUTHORIZED", "Autenticação necessária."))).api.getIdentity())).kind).toBe("unauthorized");
  });
});

describe("logout", () => {
  it("POST /api/v1/vistoria/auth/logout com corpo {} e CSRF; 204 → resolve", async () => {
    const { api, calls } = setup(() => new Response(null, { status: 204 }));
    await expect(api.logout()).resolves.toBeUndefined();
    expect(calls[0]!.url).toBe("/api/v1/vistoria/auth/logout");
    expect(calls[0]!.init).toMatchObject({ method: "POST", body: "{}", credentials: "include" });
    expect(calls[0]!.init.headers).toMatchObject({ "Content-Type": "application/json", "X-Torres-Request": "1" });
  });

  it("falha de rede → lança network (NÃO é logout confirmado)", async () => {
    const { api } = setup(() => {
      throw new TypeError("Failed to fetch");
    });
    expect(await rejection(api.logout())).toMatchObject({ kind: "network", status: null });
  });

  it.each([
    [403, "forbidden"],
    [429, "rate_limited"],
    [503, "unavailable"],
    [500, "server"],
  ])("%i → lança %s (sessão não deve ser considerada encerrada)", async (status, kind) => {
    const { api } = setup(() => json(status, envelope("X", "y")));
    expect((await rejection(api.logout())).kind).toBe(kind);
  });

  it("200 com corpo (fora do contrato 204) → invalid_response", async () => {
    expect((await rejection(setup(() => json(200, {})).api.logout())).kind).toBe("invalid_response");
  });
});

describe("sessão atual", () => {
  it("GET /api/v1/vistoria/session sem CSRF; autenticado → estado", async () => {
    const { api, calls } = setup(() => json(200, SESSION));
    expect(await api.getSession()).toEqual(SESSION);
    expect(calls[0]!.url).toBe("/api/v1/vistoria/session");
    expect(calls[0]!.init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store" });
    expect(calls[0]!.init.headers).not.toHaveProperty("X-Torres-Request");
  });

  it("{ authenticated: false } não é erro", async () => {
    expect(await setup(() => json(200, { authenticated: false })).api.getSession()).toEqual({ authenticated: false });
  });

  it("503 → unavailable; rede → network (nenhum dos dois significa \"deslogado\")", async () => {
    expect((await rejection(setup(() => json(503, envelope("SERVICE_UNAVAILABLE", "x"))).api.getSession())).kind).toBe("unavailable");
    const offline = setup(() => {
      throw new TypeError("Failed to fetch");
    });
    expect((await rejection(offline.api.getSession())).kind).toBe("network");
  });

  it("401 (sessão inválida em rota protegida) → unauthorized", async () => {
    expect((await rejection(setup(() => json(401, envelope("UNAUTHORIZED", "Autenticação necessária."))).api.getSession())).kind).toBe("unauthorized");
  });
});

describe("listTenants (P1.4.3.2)", () => {
  const A = { tenantId: "11111111-2222-4333-8444-555555555555", role: "INSPECTOR", displayName: "Vistorias São João & Cia." };
  const B = { tenantId: "66666666-7777-4888-9999-aaaaaaaaaaaa", role: "SUPER_ADMIN", displayName: null };

  it("GET /api/v1/vistoria/session/tenants: cookies, no-store, sem corpo, sem query, sem X-Torres-Request", async () => {
    const { api, calls } = setup(() => json(200, { tenants: [A] }));
    await api.listTenants();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/v1/vistoria/session/tenants");
    expect(calls[0]!.url).not.toContain("?");
    expect(calls[0]!.init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store" });
    expect(calls[0]!.init.body).toBeUndefined();
    expect(Object.keys(calls[0]!.init.headers as Record<string, string>).map((h) => h.toLowerCase())).not.toContain("x-torres-request");
  });

  it("nome preenchido e nulo; ordem do backend preservada; devolve só a lista", async () => {
    const { api } = setup(() => json(200, { tenants: [B, A] }));
    expect(await api.listTenants()).toEqual([B, A]);
  });

  it("lista vazia é resposta válida", async () => {
    expect(await setup(() => json(200, { tenants: [] })).api.listTenants()).toEqual([]);
  });

  it("campos extras (do item ou do envelope) são descartados", async () => {
    const { api } = setup(() => json(200, { tenants: [{ ...A, membershipId: "m-1", accountId: "acc" }], total: 1 }));
    const [tenant] = await api.listTenants();
    expect(Object.keys(tenant!).sort()).toEqual(["displayName", "role", "tenantId"]);
  });

  it("repassa o AbortSignal ao fetch", async () => {
    const controller = new AbortController();
    const { api, calls } = setup(() => json(200, { tenants: [] }));
    await api.listTenants({ signal: controller.signal });
    expect(calls[0]!.init.signal).toBe(controller.signal);
  });

  const { displayName: _omit, ...withoutName } = A;
  it.each([
    ["displayName ausente", { tenants: [withoutName] }],
    ["displayName vazio", { tenants: [{ ...A, displayName: "" }] }],
    ["displayName acima de 200", { tenants: [{ ...A, displayName: "x".repeat(201) }] }],
    ["displayName número", { tenants: [{ ...A, displayName: 42 }] }],
    ["papel desconhecido", { tenants: [{ ...A, role: "MANAGER" }] }],
    ["tenantId inválido", { tenants: [{ ...A, tenantId: "empresa-1" }] }],
    ["tenantId repetido", { tenants: [A, { ...B, tenantId: A.tenantId }] }],
    ["tenants não é array", { tenants: { 0: A } }],
    ["tenants ausente", {}],
  ])("%s → invalid_response", async (_label, body) => {
    expect((await rejection(setup(() => json(200, body)).api.listTenants())).kind).toBe("invalid_response");
  });

  it("displayName com exatamente 200 caracteres é aceito", async () => {
    const name = "y".repeat(200);
    expect((await setup(() => json(200, { tenants: [{ ...A, displayName: name }] })).api.listTenants())[0]!.displayName).toBe(name);
  });

  it("401 sem sessão → unauthorized (não é lista vazia)", async () => {
    expect(await rejection(setup(() => json(401, envelope("UNAUTHORIZED", "Autenticação necessária."))).api.listTenants())).toMatchObject({
      kind: "unauthorized",
      status: 401,
      code: "UNAUTHORIZED",
    });
  });

  it("429 → rate_limited com retryAfterSeconds; 503 → unavailable; rede → network (não significa deslogado)", async () => {
    const limited = setup(() => json(429, envelope("RATE_LIMITED", "Muitas requisições.", { retryAfterSeconds: 30 }), { "retry-after": "30" }));
    expect(await rejection(limited.api.listTenants())).toMatchObject({ kind: "rate_limited", retryAfterSeconds: 30 });
    expect((await rejection(setup(() => json(503, envelope("SERVICE_UNAVAILABLE", "x"))).api.listTenants())).kind).toBe("unavailable");
    const offline = setup(() => {
      throw new TypeError("Failed to fetch");
    });
    expect(await rejection(offline.api.listTenants())).toMatchObject({ kind: "network", status: null });
  });
});

describe("switchTenant (P1.4.3.3)", () => {
  const TARGET = "11111111-2222-4333-8444-555555555555";
  const SWITCHED = {
    session: { activeTenantId: TARGET, idleExpiresAt: "2026-12-07T12:30:00.000Z", absoluteExpiresAt: "2026-12-08T00:00:00.000Z" },
  };

  it("PUT /api/v1/vistoria/session/active-tenant com corpo exatamente { tenantId }, CSRF, JSON e cookies", async () => {
    const { api, calls } = setup(() => json(200, SWITCHED));
    await api.switchTenant(TARGET);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/v1/vistoria/session/active-tenant");
    expect(calls[0]!.init).toMatchObject({ method: "PUT", credentials: "include", cache: "no-store" });
    expect(calls[0]!.init.headers).toMatchObject({ "Content-Type": "application/json", "X-Torres-Request": "1" });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ tenantId: TARGET });
  });

  it("devolve só os três campos da nova sessão", async () => {
    const { api } = setup(() => json(200, SWITCHED));
    expect(await api.switchTenant(TARGET)).toEqual(SWITCHED.session);
  });

  it("campos extras (na sessão ou no envelope) são descartados; nada de token ou papel no retorno", async () => {
    const { api } = setup(() => json(200, { session: { ...SWITCHED.session, token: "x", role: "SUPER_ADMIN", familyId: "f" }, extra: true }));
    const result = await api.switchTenant(TARGET);
    expect(Object.keys(result).sort()).toEqual(["absoluteExpiresAt", "activeTenantId", "idleExpiresAt"]);
  });

  it("activeTenantId devolvido em maiúsculas é aceito (comparação sem distinguir caixa)", async () => {
    const { api } = setup(() => json(200, { session: { ...SWITCHED.session, activeTenantId: TARGET.toUpperCase() } }));
    expect((await api.switchTenant(TARGET)).activeTenantId).toBe(TARGET.toUpperCase());
  });

  it("repassa o AbortSignal ao fetch", async () => {
    const controller = new AbortController();
    const { api, calls } = setup(() => json(200, SWITCHED));
    await api.switchTenant(TARGET, { signal: controller.signal });
    expect(calls[0]!.init.signal).toBe(controller.signal);
  });

  it("campos passados por engano junto do id nunca vão no corpo", async () => {
    const { api, calls } = setup(() => json(200, SWITCHED));
    await (api.switchTenant as unknown as (id: string, options: object) => Promise<unknown>)(TARGET, { role: "SUPER_ADMIN", accountId: "a" });
    expect(Object.keys(JSON.parse(String(calls[0]!.init.body)))).toEqual(["tenantId"]);
  });

  it.each([["não-é-uuid"], [""], ["11111111-2222-4333-8444-55555555555"], [123], [null], [undefined]])(
    "tenantId inválido (%j) → TypeError sem requisição",
    async (value) => {
      const { api, fetch } = setup(() => json(200, SWITCHED));
      await expect(api.switchTenant(value as string)).rejects.toThrow(TypeError);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  const { idleExpiresAt: _omit, ...withoutIdle } = SWITCHED.session;
  it.each([
    ["activeTenantId de outra empresa", { session: { ...SWITCHED.session, activeTenantId: "66666666-7777-4888-9999-aaaaaaaaaaaa" } }],
    ["activeTenantId inválido", { session: { ...SWITCHED.session, activeTenantId: "empresa-1" } }],
    ["data sem formato ISO", { session: { ...SWITCHED.session, idleExpiresAt: "amanhã" } }],
    ["campo de data ausente", { session: withoutIdle }],
    ["sem o objeto session", SWITCHED.session],
    ["corpo vazio", {}],
  ])("resposta fora do contrato (%s) → invalid_response", async (_label, body) => {
    expect((await rejection(setup(() => json(200, body)).api.switchTenant(TARGET))).kind).toBe("invalid_response");
  });

  it("200 sem corpo → invalid_response", async () => {
    expect((await rejection(setup(() => new Response(null, { status: 204 })).api.switchTenant(TARGET))).kind).toBe("invalid_response");
  });

  it.each([
    [400, "VALIDATION_ERROR", "validation"],
    [401, "UNAUTHORIZED", "unauthorized"],
    [403, "FORBIDDEN", "forbidden"],
    [404, "TENANT_NOT_SELECTABLE", "not_found"],
    [500, "INTERNAL_ERROR", "server"],
    [503, "SERVICE_UNAVAILABLE", "unavailable"],
  ])("%i %s → kind %s, código preservado", async (status, code, kind) => {
    expect(await rejection(setup(() => json(status, envelope(code, "Mensagem."))).api.switchTenant(TARGET))).toMatchObject({ kind, status, code });
  });

  it("429 → rate_limited com retryAfterSeconds", async () => {
    const { api } = setup(() => json(429, envelope("RATE_LIMITED", "Muitas requisições.", { retryAfterSeconds: 45 }), { "retry-after": "45" }));
    expect(await rejection(api.switchTenant(TARGET))).toMatchObject({ kind: "rate_limited", retryAfterSeconds: 45 });
  });

  it("falha de rede → network (o resultado da troca é desconhecido)", async () => {
    const { api } = setup(() => {
      throw new TypeError("Failed to fetch");
    });
    expect(await rejection(api.switchTenant(TARGET))).toMatchObject({ kind: "network", status: null });
  });
});
