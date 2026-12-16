import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import type { PrincipalLoader, TenantRole } from "../../server/src/modules/auth/principal/load-principal.ts";
import { createSessionService, type IssuedSession } from "../../server/src/modules/auth/session/session-service.ts";
import { LOCAL_DATA_KEY_LIMITS, LOCAL_DATA_KEY_URL } from "../../server/src/modules/local-data/local-data-key.routes.ts";
import { createLocalDataKeyService, type LocalDataKeyService } from "../../server/src/modules/local-data/local-data-key-service.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";
import { createTestDataKeys } from "./support/test-data-keys.ts";

/** Contrato da chave dos dados locais: aplicação e serviço reais; KMS e tabela são dublês de teste. */

const ORIGIN = "http://localhost:3000";
const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup({ enabled = true, service }: { enabled?: boolean; service?: LocalDataKeyService } = {}) {
  const config = loadConfig({ NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001", API_LOG_LEVEL: "debug" });
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const keys = createTestDataKeys();
  const principals: PrincipalLoader = {
    loadPrincipal: vi.fn(async (session) => {
      const membership = fake.memberships.find((m) => m.account_id === session.accountId && m.tenant_id === session.activeTenantId && m.status === "active");
      if (!membership) return { ok: false as const, reason: "membership_inactive" as const };
      return {
        ok: true as const,
        principal: { type: "TENANT_MEMBER" as const, accountId: session.accountId, sessionId: session.sessionId, tenantId: membership.tenant_id, membershipId: "m", role: membership.role as TenantRole },
      };
    }),
  };
  const logs: string[] = [];
  const app = await buildApp({
    config, database: null, sessions, principals,
    ...(enabled ? { localDataKeys: service ?? createLocalDataKeyService(keys) } : {}),
    logDestination: { write: (line: string) => void logs.push(line) },
  });
  apps.push(app);
  const tenants = [fake.addTenant("active"), fake.addTenant("active")] as const;
  const account = () => {
    const { id } = fake.addAccount();
    for (const tenant of tenants) fake.addMembership(id, tenant, "INSPECTOR");
    return id;
  };
  const enter = async (accountId: string, tenantId: string = tenants[0]) =>
    (await sessions.switchActiveTenant((await sessions.createSession({ product: "vistoria", accountId, principalType: "TENANT_MEMBER" }))!.principal, tenantId))!;
  const request = (issued: IssuedSession | null, headers: Record<string, string | undefined> = {}, payload: unknown = {}, url = LOCAL_DATA_KEY_URL) =>
    app.inject({
      method: "POST",
      url,
      headers: Object.fromEntries(
        Object.entries({
          origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json",
          ...(issued ? { cookie: `torres_vistoria_sid=${issued.token.reveal()}`, "x-torres-session": issued.principal.sessionId } : {}),
          ...headers,
        }).filter((entry): entry is [string, string] => entry[1] !== undefined),
      ),
      payload: JSON.stringify(payload),
    });
  return { app, fake, sessions, keys, principals, logs, tenants, account, enter, request };
}
type Ring = { algorithm: string; activeKeyId: string; keys: Array<{ id: string; version: number; key: string }>; expiresAt: string };
const codeOf = (response: { json(): unknown }) => (response.json() as { error: { code: string } }).error.code;

describe("sem KMS (situação real da aplicação)", () => {
  it("503 sem chave nenhuma, mesmo com sessão e requisição perfeitas", async () => {
    const s = await setup({ enabled: false });
    const response = await s.request(await s.enter(s.account()));
    expect(response.statusCode).toBe(503);
    expect(codeOf(response)).toBe("LOCAL_DATA_KEY_UNAVAILABLE");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(Object.keys(response.json())).toEqual(["error"]);
  });

  it("o servidor não tem implementação das portas, e o ponto de entrada não liga a rota", () => {
    const files = readdirSync("server/src", { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
    const using = files.filter((file) => /DataKeyManager|WrappedDataKeyStore|createLocalDataKeyService|localDataKeys\b/.test(readFileSync(path.join("server/src", file), "utf8"))).map((file) => file.replace(/\\/g, "/"));
    expect(using.sort()).toEqual(["app.ts", "modules/local-data/local-data-key-service.ts"]);
    expect(readFileSync("server/src/app.ts", "utf8")).toContain("localDataKeys = null,");
    const config = readFileSync("server/src/config/env.ts", "utf8") + readFileSync("server/.env.example", "utf8");
    expect(config).not.toMatch(/LOCAL_DATA|DATA_KEY/);
  });
});

describe("entrega, com KMS de teste", () => {
  it("sessão válida: chave de 256 bits, versão e identificação; mesma chave para a mesma conta e empresa, mesmo em outro login", async () => {
    const s = await setup();
    const account = s.account();
    const issued = await s.enter(account);
    const response = await s.request(issued);
    expect(response.statusCode).toBe(200);
    const ring = response.json() as Ring;
    expect(ring).toEqual({
      algorithm: "A256GCM",
      activeKeyId: ring.keys[0]!.id,
      keys: [{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), version: 1, key: expect.stringMatching(/^[\w-]{43}$/) }],
      expiresAt: issued.principal.absoluteExpiresAt.toISOString(),
    });
    expect(Buffer.from(ring.keys[0]!.key, "base64url")).toHaveLength(32);
    expect((await s.request(await s.enter(account))).json().keys).toEqual(ring.keys);
  });

  it("outra conta da mesma empresa e a mesma conta em outra empresa recebem chaves diferentes", async () => {
    const s = await setup();
    const account = s.account();
    const responses = [await s.request(await s.enter(account)), await s.request(await s.enter(account, s.tenants[1])), await s.request(await s.enter(s.account()))];
    expect(new Set(responses.map((response) => (response.json() as Ring).keys[0]!.key)).size).toBe(3);
    expect(s.keys.rows.size).toBe(3);
  });

  it("duas abas pedindo pela primeira vez ao mesmo tempo recebem a MESMA chave", async () => {
    const s = await setup();
    const issued = await s.enter(s.account());
    const bodies = await Promise.all(Array.from({ length: 6 }, async () => (await s.request(issued)).json() as Ring));
    expect(new Set(bodies.map((body) => body.keys[0]!.key)).size).toBe(1);
  });

  it("escolher conta, empresa, sessão ou chave pelo corpo: 400; pela URL ou cabeçalho: ignorado", async () => {
    const s = await setup();
    const issued = await s.enter(s.account());
    const victim = s.account();
    for (const body of [{ accountId: victim }, { tenantId: s.tenants[1] }, { sessionId: randomUUID() }, { keyId: randomUUID() }, { version: 1 }, []]) {
      const response = await s.request(issued, {}, body);
      expect(response.statusCode, JSON.stringify(body)).toBe(400);
    }
    expect(s.keys.rows.size).toBe(0);
    const response = await s.request(issued, { "x-account-id": victim, "x-tenant-id": s.tenants[1] }, {}, `${LOCAL_DATA_KEY_URL}?accountId=${victim}&tenantId=${s.tenants[1]}`);
    if (response.statusCode === 200) {
      expect([...s.keys.rows.keys()]).toEqual([s.keys.spaceOf({ tenantId: s.tenants[0], accountId: issued.principal.accountId })]);
      expect(s.keys.seen.every((context) => context.accountId === issued.principal.accountId && context.tenantId === s.tenants[0])).toBe(true);
    } else expect(response.statusCode).toBe(400);
  });

  it("sem sessão, revogada, expirada, divergente, sem declarar a sessão ou com vínculo inativo: recusada sem tocar no KMS", async () => {
    const s = await setup();
    const account = s.account();
    const issued = await s.enter(account);
    const other = await s.enter(s.account());
    expect((await s.request(null)).statusCode).toBe(401);
    expect(codeOf(await s.request(issued, { "x-torres-session": undefined }))).toBe("EXPECTED_SESSION_REQUIRED");
    expect(codeOf(await s.request(issued, { "x-torres-session": other.principal.sessionId }))).toBe("SESSION_MISMATCH");

    const row = s.fake.sessions.find((session) => session.id === issued.principal.sessionId)!;
    const absolute = row.absolute_expires_at;
    row.absolute_expires_at = new Date(Date.now() - 1_000);
    expect((await s.request(issued)).statusCode).toBe(401);
    row.absolute_expires_at = absolute;
    await s.sessions.revokeSession(issued.principal.sessionId, "user_revoked");
    expect((await s.request(issued)).statusCode).toBe(401);

    const again = await s.enter(account);
    s.fake.memberships.find((m) => m.account_id === account && m.tenant_id === s.tenants[0])!.status = "suspended";
    expect((await s.request(again)).statusCode).toBe(401);
    expect(s.keys.rows.size).toBe(0);
    expect(s.keys.seen).toEqual([]);
  });

  it("CSRF: origem estranha, sem marca ou tipo de conteúdo errado → 403; GET não existe", async () => {
    const s = await setup();
    const issued = await s.enter(s.account());
    for (const headers of [{ origin: "https://atacante.test" }, { "x-torres-request": undefined }, { "content-type": "text/plain" }]) {
      expect((await s.request(issued, headers)).statusCode, JSON.stringify(headers)).toBe(403);
    }
    expect((await s.app.inject({ method: "GET", url: LOCAL_DATA_KEY_URL })).statusCode).toBe(404);
    expect(s.keys.rows.size).toBe(0);
  });

  it("sem cache, e nenhum material de chave no log, nem em nível debug", async () => {
    const s = await setup();
    const account = s.account();
    const response = await s.request(await s.enter(account));
    expect(response.headers["cache-control"]).toBe("no-store");
    const output = s.logs.join("");
    const material = Buffer.from((response.json() as Ring).keys[0]!.key, "base64url");
    const wrapped = [...s.keys.rows.values()][0]![0]!.wrapped;
    expect(output).toContain("LOCAL_DATA_KEY_ISSUED");
    for (const bytes of [material, wrapped]) {
      for (const encoding of ["base64url", "base64", "hex"] as const) expect(output).not.toContain(bytes.toString(encoding));
    }
  });

  it("limite próprio por sessão", async () => {
    const s = await setup();
    const issued = await s.enter(s.account());
    const statuses: number[] = [];
    for (let index = 0; index <= LOCAL_DATA_KEY_LIMITS.perSession.max; index += 1) statuses.push((await s.request(issued)).statusCode);
    expect(statuses.slice(0, -1).every((status) => status === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});

describe("falha do KMS e das chaves", () => {
  it("KMS fora do ar: 503 sem chave provisória e sem gravar nada; detalhe interno não sai nem no log; volta com a mesma chave", async () => {
    const s = await setup();
    const issued = await s.enter(s.account());
    s.keys.fail(true);
    const first = await s.request(issued);
    expect([first.statusCode, codeOf(first)]).toEqual([503, "LOCAL_DATA_KEY_UNAVAILABLE"]);
    expect(s.keys.rows.size).toBe(0);
    s.keys.fail(false);
    const ring = (await s.request(issued)).json() as Ring;
    s.keys.fail(true);
    expect((await s.request(issued)).statusCode).toBe(503);
    s.keys.fail(false);
    expect((await s.request(issued)).json().keys).toEqual(ring.keys);
    expect(first.body + s.logs.join("")).not.toContain("detalhe-interno-do-kms");
  });

  it("erro inesperado do próprio serviço: 503 genérico, e a mensagem dele não vai para a resposta nem para o log", async () => {
    const s = await setup({ service: { load: async () => { throw new Error("material-que-nao-pode-sair"); } } });
    const response = await s.request(await s.enter(s.account()));
    expect([response.statusCode, codeOf(response)]).toEqual([503, "LOCAL_DATA_KEY_UNAVAILABLE"]);
    expect(s.logs.join("")).toContain("LOCAL_DATA_KEY_FAILED");
    expect(response.body + s.logs.join("")).not.toContain("material-que-nao-pode-sair");
  });

  it("chave protegida adulterada, copiada de outra conta ou de versão trocada: 503, nunca outra chave nem lista parcial", async () => {
    const s = await setup();
    const a = await s.enter(s.account());
    const b = await s.enter(s.account());
    await s.request(a);
    await s.request(b);
    const spaceA = s.keys.spaceOf({ tenantId: s.tenants[0], accountId: a.principal.accountId });
    const spaceB = s.keys.spaceOf({ tenantId: s.tenants[0], accountId: b.principal.accountId });
    const good = s.keys.rows.get(spaceA)![0]!;
    const flipped = Buffer.from(good.wrapped);
    flipped[40]! ^= 1;
    for (const broken of [[{ ...good, wrapped: flipped }], s.keys.rows.get(spaceB)!, [{ ...good, version: 2 }], [good, { ...good, id: randomUUID(), version: 2, wrapped: flipped }], [good, good]]) {
      s.keys.rows.set(spaceA, broken);
      expect((await s.request(a)).statusCode).toBe(503);
    }
    s.keys.rows.set(spaceA, [good]);
    expect((await s.request(a)).statusCode).toBe(200);
  });

  it("rotação da chave de dados: a nova fica ativa e a anterior continua disponível; a da mestra não muda nenhuma", async () => {
    const s = await setup();
    const issued = await s.enter(s.account());
    const scope = { tenantId: s.tenants[0], accountId: issued.principal.accountId };
    const before = (await s.request(issued)).json() as Ring;
    const id = randomUUID();
    await s.keys.rotateDataKey(scope, id);
    const rotated = (await s.request(issued)).json() as Ring;
    expect(rotated.activeKeyId).toBe(id);
    expect(rotated.keys.map((key) => key.version)).toEqual([2, 1]);
    expect(rotated.keys[1]).toEqual(before.keys[0]);
    expect(rotated.keys[0]!.key).not.toBe(before.keys[0]!.key);
    await s.keys.rotateMasterKey();
    expect((await s.request(issued)).json()).toEqual(rotated);
  });
});
