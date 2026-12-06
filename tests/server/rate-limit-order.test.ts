import type { FastifyInstance, FastifyRequest } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import {
  LIST_TENANTS_URL,
  SWITCH_LIMITS,
  SWITCH_TENANT_URL,
  switchSessionKey,
} from "../../server/src/modules/auth/session/active-tenant.routes.ts";
import { createSessionService } from "../../server/src/modules/auth/session/session-service.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.3.6.3 — ordem e escopo do rate limit. Aplicação real (`buildApp` +
 * `inject`), serviço de sessão real sobre o banco falso em memória (cada
 * consulta fica registrada em `fake.statements`), sem PostgreSQL.
 */

const ORIGIN = "http://localhost:3000";
const BASE = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001", API_LOG_LEVEL: "info" };
const COOKIE = "torres_vistoria_sid";
const csrf = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const FORGED = `${COOKIE}=${"A".repeat(43)}`;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(env: Record<string, string> = {}) {
  const config = loadConfig({ ...BASE, ...env });
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const lines: string[] = [];
  const app = await buildApp({ config, sessions, principals: null, logDestination: { write: (chunk) => void lines.push(chunk) } });
  apps.push(app);
  app.get("/api/v1/vistoria/teste/publico", { config: { auth: { public: { reason: "teste: rota pública limitada" } } } }, async () => ({ ok: true }));

  /** Conta TENANT_MEMBER com vínculo em duas empresas, e sessão sem empresa. */
  async function member() {
    const account = fake.addAccount();
    const tenantA = fake.addTenant("active");
    const tenantB = fake.addTenant("active");
    fake.addMembership(account.id, tenantA);
    fake.addMembership(account.id, tenantB);
    const issued = (await sessions.createSession({ product: "vistoria", accountId: account.id, principalType: "TENANT_MEMBER" }))!;
    return { account, tenantA, tenantB, issued };
  }
  const tokenFrom = (header: unknown) => new RegExp(`^${COOKIE}=([^;]+);`).exec(String(header))?.[1] ?? null;
  const get = (url: string, headers: Record<string, string> = {}, remoteAddress = "198.51.100.10") =>
    app.inject({ method: "GET", url, headers, remoteAddress });
  const put = (token: string | null, tenantId: string, extra: { headers?: Record<string, string>; remoteAddress?: string } = {}) =>
    app.inject({
      method: "PUT",
      url: SWITCH_TENANT_URL,
      headers: { ...(token ? { cookie: `${COOKIE}=${token}` } : {}), ...csrf, ...extra.headers },
      payload: { tenantId },
      remoteAddress: extra.remoteAddress ?? "198.51.100.10",
    });
  const statuses = async (n: number, request: (i: number) => Promise<{ statusCode: number }>) => {
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push((await request(i)).statusCode);
    return out;
  };
  return { app, fake, sessions, member, tokenFrom, get, put, statuses, output: () => lines.join("") };
}

const expect429Contract = (response: { statusCode: number; headers: Record<string, unknown>; json: () => unknown }) => {
  expect(response.statusCode).toBe(429);
  expect(Number(response.headers["retry-after"])).toBeGreaterThanOrEqual(1);
  expect(response.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  expect(response.headers["x-content-type-options"]).toBe("nosniff");
  const body = response.json() as { error: { details: { retryAfterSeconds: number } } };
  expect(Object.keys(body)).toEqual(["error"]);
  expect(body.error).toEqual({
    code: "RATE_LIMITED",
    message: "Muitas requisições. Tente novamente em instantes.",
    requestId: response.headers["x-request-id"],
    details: { retryAfterSeconds: expect.any(Number) },
  });
  expect(body.error.details.retryAfterSeconds).toBeGreaterThanOrEqual(1);
};

// ---------------------------------------------------------------------------
// Limite geral ANTES da autenticação
// ---------------------------------------------------------------------------

describe("limite geral antes da autenticação", () => {
  it("1. sem cookie: 401 até o limite, depois 429 com o contrato atual", async () => {
    const { get, statuses } = await setup({ API_RATE_LIMIT_MAX: "3" });
    expect(await statuses(3, () => get(LIST_TENANTS_URL))).toEqual([401, 401, 401]);
    expect429Contract(await get(LIST_TENANTS_URL));
  });

  it("2. token forjado bem formado: depois do limite, NENHUMA consulta ao banco", async () => {
    const { fake, get, statuses } = await setup({ API_RATE_LIMIT_MAX: "3" });
    const before = fake.statements.length;
    expect(await statuses(3, () => get(LIST_TENANTS_URL, { cookie: FORGED }))).toEqual([401, 401, 401]);
    const queriesWithinLimit = fake.statements.length - before;
    expect(queriesWithinLimit).toBe(3);
    expect(await statuses(20, () => get(LIST_TENANTS_URL, { cookie: FORGED }))).toEqual(Array(20).fill(429));
    expect(fake.statements.length - before).toBe(queriesWithinLimit);
  });

  it("3. CSRF inválido é contado (sem tocar a sessão) e consome o mesmo limite do cliente", async () => {
    const { fake, member, get, put, statuses } = await setup({ API_RATE_LIMIT_MAX: "3" });
    const { tenantA, issued } = await member();
    const before = fake.statements.length;
    const noCsrf = await statuses(3, () =>
      put(issued.token.reveal(), tenantA, { headers: { origin: "https://atacante.test" } }),
    );
    expect(noCsrf).toEqual([403, 403, 403]);
    expect(fake.statements.length).toBe(before); // CSRF recusa antes da sessão
    // O mesmo cliente, agora com sessão válida, já esgotou o limite geral.
    const blocked = await get(LIST_TENANTS_URL, { cookie: `${COOKIE}=${issued.token.reveal()}` });
    expect429Contract(blocked);
    expect(fake.statements.length).toBe(before);
  });

  it("4. requisições autenticadas continuam limitadas, e o 429 não consulta a sessão", async () => {
    const { fake, member, get, statuses } = await setup({ API_RATE_LIMIT_MAX: "3" });
    const { issued } = await member();
    const cookie = { cookie: `${COOKIE}=${issued.token.reveal()}` };
    expect(await statuses(3, () => get(LIST_TENANTS_URL, cookie))).toEqual([200, 200, 200]);
    const before = fake.statements.length;
    expect429Contract(await get(LIST_TENANTS_URL, cookie));
    expect(fake.statements.length).toBe(before);
  });

  it("sessão revogada também é contada", async () => {
    const { sessions, member, get, statuses } = await setup({ API_RATE_LIMIT_MAX: "2" });
    const { issued } = await member();
    await sessions.revokeSession(issued.principal.sessionId, "logout");
    const cookie = { cookie: `${COOKIE}=${issued.token.reveal()}` };
    expect(await statuses(3, () => get(LIST_TENANTS_URL, cookie))).toEqual([401, 401, 429]);
  });
});

// ---------------------------------------------------------------------------
// Limites adicionais do PUT de troca
// ---------------------------------------------------------------------------

describe("limites adicionais da troca de empresa", () => {
  it("valores conservadores definidos", () => {
    expect(SWITCH_LIMITS).toEqual({ perSession: { max: 10, timeWindowMs: 60_000 }, perIp: { max: 30, timeWindowMs: 60_000 } });
  });

  it("5a. por sessão: 10 trocas por minuto, mesmo encadeando os tokens novos de cada troca", async () => {
    const { fake, member, put, tokenFrom } = await setup();
    const { tenantA, tenantB, issued } = await member();
    let token = issued.token.reveal();
    for (let i = 0; i < SWITCH_LIMITS.perSession.max; i++) {
      const response = await put(token, i % 2 === 0 ? tenantA : tenantB);
      expect(response.statusCode, `troca ${i + 1}`).toBe(200);
      token = tokenFrom(response.headers["set-cookie"])!;
    }
    const events = fake.authEvents.length;
    const blocked = await put(token, tenantA); // token novo, mesma sessão lógica (família)
    expect429Contract(blocked);
    expect(blocked.headers["set-cookie"]).toBeUndefined();
    expect(fake.authEvents.length).toBe(events); // nada revogado, criado ou auditado
  });

  it("5b. por IP: 30 por minuto somando sessões diferentes do mesmo IP; outro IP segue livre", async () => {
    const { member, put } = await setup();
    const results: number[] = [];
    for (let s = 0; s < 4; s++) {
      const { issued } = await member();
      // Cada sessão fica abaixo do limite por sessão (8 < 10). Empresa não selecionável (404): o token não muda.
      for (let i = 0; i < 8; i++) results.push((await put(issued.token.reveal(), "00000000-0000-4000-8000-00000000dead")).statusCode);
    }
    expect(results.slice(0, SWITCH_LIMITS.perIp.max)).toEqual(Array(SWITCH_LIMITS.perIp.max).fill(404));
    expect(results.slice(SWITCH_LIMITS.perIp.max)).toEqual([429, 429]);
    const other = await member();
    expect((await put(other.issued.token.reveal(), other.tenantA, { remoteAddress: "203.0.113.50" })).statusCode).toBe(200);
  });

  it("6. duas sessões não compartilham o contador por sessão", async () => {
    const { member, put } = await setup();
    const a = await member();
    const b = await member();
    const missing = "00000000-0000-4000-8000-00000000dead";
    for (let i = 0; i < SWITCH_LIMITS.perSession.max; i++) expect((await put(a.issued.token.reveal(), missing)).statusCode).toBe(404);
    expect((await put(a.issued.token.reveal(), missing)).statusCode).toBe(429);
    // Mesmo IP (11 tentativas < 30), outra sessão: livre.
    expect((await put(b.issued.token.reveal(), b.tenantA)).statusCode).toBe(200);
  });

  it("a troca continua exigindo CSRF e sessão: o limite adicional não substitui nada", async () => {
    const { member, put, app } = await setup();
    const { tenantA, issued } = await member();
    expect((await put(issued.token.reveal(), tenantA, { headers: { "x-torres-request": "0" } })).statusCode).toBe(403);
    expect((await put(null, tenantA)).statusCode).toBe(401);
    const noBodyCsrf = await app.inject({ method: "PUT", url: SWITCH_TENANT_URL, payload: { tenantId: tenantA } });
    expect(noBodyCsrf.statusCode).toBe(403);
  });

  it("7. token bruto nunca aparece na chave nem nos logs", async () => {
    const { member, put, tokenFrom, output } = await setup();
    const { tenantA, issued } = await member();
    const key = switchSessionKey({ auth: { session: issued.principal } } as unknown as FastifyRequest);
    expect(key).toBe(`troca-empresa:familia:${issued.principal.familyId}`);
    expect(key).not.toContain(issued.token.reveal());
    const tokens = [issued.token.reveal()];
    let token = issued.token.reveal();
    for (let i = 0; i < SWITCH_LIMITS.perSession.max + 2; i++) {
      const response = await put(token, tenantA);
      const next = tokenFrom(response.headers["set-cookie"]);
      if (next) tokens.push((token = next));
    }
    const log = output();
    for (const secret of tokens) expect(log).not.toContain(secret);
    expect(log).not.toMatch(/torres_vistoria_sid=/);
  });
});

// ---------------------------------------------------------------------------
// /health, contagem única, proxy, rotas públicas e 404
// ---------------------------------------------------------------------------

describe("escopo dos limites", () => {
  it("8. /health tem limite independente e não consome o geral (nem o contrário)", async () => {
    const { get, statuses } = await setup({ API_RATE_LIMIT_MAX: "2", API_RATE_LIMIT_HEALTH_MAX: "5" });
    const health = await statuses(5, () => get("/health"));
    expect(health).toEqual([200, 200, 200, 200, 200]);
    expect((await get("/health")).statusCode).toBe(429);
    // O geral está intacto depois das 6 chamadas ao /health.
    expect(await statuses(3, () => get(LIST_TENANTS_URL))).toEqual([401, 401, 429]);
    // /health/ready: mesmo limite próprio (comportamento atual: 503 sem banco).
    const fresh = await setup({ API_RATE_LIMIT_MAX: "2", API_RATE_LIMIT_HEALTH_MAX: "3" });
    expect(await fresh.statuses(4, () => fresh.get("/health/ready"))).toEqual([503, 503, 503, 429]);
  });

  it("9. contagem única: cada requisição consome exatamente 1 do geral (inclusive PUT com limites adicionais e 404)", async () => {
    const { member, get, put } = await setup({ API_RATE_LIMIT_MAX: "50", API_RATE_LIMIT_HEALTH_MAX: "50" });
    const { tenantA, issued } = await member();
    const remaining = (response: { headers: Record<string, unknown> }) => Number(response.headers["x-ratelimit-remaining"]);
    const sequence = [
      remaining(await get(LIST_TENANTS_URL)),
      remaining(await get(LIST_TENANTS_URL, { cookie: `${COOKIE}=${issued.token.reveal()}` })),
      remaining(await put(issued.token.reveal(), tenantA)),
      remaining(await get("/api/v1/vistoria/nao-existe")),
      remaining(await get("/api/v1/vistoria/teste/publico")),
    ];
    expect(sequence).toEqual([49, 48, 47, 46, 45]);
    // /health: só o próprio contador, também de 1 em 1, e com o próprio limite nos cabeçalhos.
    const h1 = await get("/health");
    const h2 = await get("/health");
    expect([h1.headers["x-ratelimit-limit"], remaining(h1), remaining(h2)]).toEqual(["50", 49, 48]);
    expect(remaining(await get(LIST_TENANTS_URL))).toBe(44);
  });

  it("10. X-Forwarded-For não contorna o limite fora de conexão confiável", async () => {
    const plain = await setup({ API_RATE_LIMIT_MAX: "2" });
    const forged = (i: number) => plain.get(LIST_TENANTS_URL, { cookie: FORGED, "x-forwarded-for": `203.0.113.${i}` });
    expect(await plain.statuses(5, forged)).toEqual([401, 401, 429, 429, 429]);

    const proxied = await setup({ API_RATE_LIMIT_MAX: "2", API_TRUST_PROXY: "10.0.0.0/8" });
    const direct = (i: number) => proxied.get(LIST_TENANTS_URL, { "x-forwarded-for": `203.0.113.${i}` }, "198.51.100.77");
    expect(await proxied.statuses(5, direct)).toEqual([401, 401, 429, 429, 429]);
    // Atrás do proxy confiável, o cliente real (último salto não confiável) é a chave.
    const viaProxy = () => proxied.get(LIST_TENANTS_URL, { "x-forwarded-for": "203.0.113.200" }, "10.0.0.2");
    expect(await proxied.statuses(3, viaProxy)).toEqual([401, 401, 429]);
  });

  it("11. 429 do limite adicional segue o mesmo contrato do geral", async () => {
    const { member, put } = await setup();
    const { issued } = await member();
    const missing = "00000000-0000-4000-8000-00000000dead";
    for (let i = 0; i < SWITCH_LIMITS.perSession.max; i++) await put(issued.token.reveal(), missing);
    const blocked = await put(issued.token.reveal(), missing);
    expect429Contract(blocked);
    // Os cabeçalhos x-ratelimit-* continuam descrevendo o limite GERAL.
    expect(blocked.headers["x-ratelimit-limit"]).toBe("300");
  });

  it("12. rota pública de produto e 404 são limitadas como antes; /api não aceita limite próprio pós-autenticação", async () => {
    const { get, statuses } = await setup({ API_RATE_LIMIT_MAX: "2" });
    expect(await statuses(3, () => get("/api/v1/vistoria/teste/publico"))).toEqual([200, 200, 429]);
    const fresh = await setup({ API_RATE_LIMIT_MAX: "2" });
    expect(await fresh.statuses(3, (i) => fresh.get(`/nao-existe-${i}`))).toEqual([404, 404, 429]);
    const unstarted = await setup();
    // Fora da API o limite próprio continua aceito (ex.: /health).
    expect(() => unstarted.app.get("/interno/limite-proprio", { config: { rateLimit: { max: 1 } } }, async () => ({}))).not.toThrow();
    expect(() =>
      unstarted.app.get(
        "/api/v1/vistoria/teste/limite-proprio",
        { config: { auth: { public: { reason: "teste: limite próprio" } }, rateLimit: { max: 1 } } },
        async () => ({}),
      ),
    ).toThrow(/config\.rateLimit não é aceito em rotas da API/);
  });

  it("rate limit desligado (fora de production): nem geral nem adicionais", async () => {
    const { member, put, get, statuses } = await setup({ API_RATE_LIMIT_ENABLED: "false", API_RATE_LIMIT_MAX: "1" });
    const { tenantA, issued } = await member();
    expect(await statuses(3, () => get(LIST_TENANTS_URL))).toEqual([401, 401, 401]);
    const missing = "00000000-0000-4000-8000-00000000dead";
    const results = await statuses(SWITCH_LIMITS.perSession.max + 2, () => put(issued.token.reveal(), missing));
    expect(results.every((status) => status === 404)).toBe(true);
    expect((await put(issued.token.reveal(), tenantA)).statusCode).toBe(200);
  });
});
