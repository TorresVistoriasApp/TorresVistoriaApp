// @vitest-environment node
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app";
import { loadConfig } from "../../server/src/config/env";
import type { LoginService } from "../../server/src/modules/auth/login/login-service";
import type { MfaElevationService } from "../../server/src/modules/auth/mfa/mfa-elevation-service";
import type { MfaLoginService } from "../../server/src/modules/auth/mfa/mfa-login-service";
import type { PrincipalLoader, TenantRole } from "../../server/src/modules/auth/principal/load-principal";
import { MFA_CHALLENGE_MAX_ATTEMPTS } from "../../server/src/modules/auth/mfa/mfa-challenge-repository";
import { normalizeRecoveryCode } from "../../server/src/modules/auth/mfa/recovery-codes";
import { createSessionIdentityService } from "../../server/src/modules/auth/session/session-identity";
import { createSessionService, type IssuedSession } from "../../server/src/modules/auth/session/session-service";
import { generateSessionToken } from "../../server/src/modules/auth/session/session-token";
import { createFakeSessionDb } from "../server/support/fake-session-db";
import { fakeIndexedDb, fakeLocalStorage } from "../helpers/fake-browser-storage";

/**
 * P1.5.3.6 — segundo fator no modo Torres, ponta a ponta e sem PostgreSQL: rotas,
 * cookies, CSRF, política N4 e sessão esperada REAIS do servidor; cliente, controlador,
 * identidade e fluxo de elevação REAIS do frontend.
 *
 * Os serviços de MFA são dublês com a regra do banco (desafio de uso único, elevação
 * presa a UMA sessão). A regra real está nos testes PostgreSQL de `tests/server`.
 */

const ORIGIN = "http://localhost:3000";
const SESSION_COOKIE = "torres_vistoria_sid";
const CHALLENGE_COOKIE = "torres_vistoria_mfa";
const TOTP = "918273";
const RECOVERY = "ABCD2345WXYZ";
const INSPECTION = "55555555-5555-4555-8555-555555555555";
const MINUTE = 60_000;

let idb: ReturnType<typeof fakeIndexedDb>;
let disk: Map<string, string>;
const apps: FastifyInstance[] = [];
const disposers: Array<() => void> = [];

beforeEach(() => {
  idb = fakeIndexedDb();
  disk = new Map();
  vi.stubGlobal("indexedDB", idb);
  vi.stubGlobal("localStorage", fakeLocalStorage(disk));
  vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
});
afterEach(async () => {
  while (disposers.length) disposers.pop()!();
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

interface Person {
  id: string;
  tenantId: string;
  mfa: boolean;
}

async function server() {
  const config = loadConfig({ NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" });
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const people = new Map<string, Person>();
  const byId = (accountId: string) => [...people.values()].find((person) => person.id === accountId)!;
  const roleOf = (person: Person) => fake.memberships.find((m) => m.account_id === person.id && m.tenant_id === person.tenantId)!.role as TenantRole;

  /** Elevações por SESSÃO: sessão nova (login, troca de empresa) nasce sem nenhuma. */
  const elevations = new Map<string, number>();
  const challenges = new Map<string, { person: Person; expiresAt: number; attempts: number }>();
  const usedRecovery = new Set<string>();
  let blockedMs = 0;

  const enter = async (person: Person): Promise<IssuedSession> => {
    const created = (await sessions.createSession({ product: "vistoria", accountId: person.id, principalType: "TENANT_MEMBER" }))!;
    return (await sessions.switchActiveTenant(created.principal, person.tenantId))!;
  };
  const identityOf = (person: Person) => ({ principalType: "TENANT_MEMBER", activeTenantId: person.tenantId, role: roleOf(person), tenantSelectionRequired: false }) as const;
  const accepts = (proof: { type: string; code: string }) => {
    if (proof.type === "totp") return proof.code === TOTP;
    const code = normalizeRecoveryCode(proof.code);
    if (code !== RECOVERY || usedRecovery.has(code)) return false;
    usedRecovery.add(code);
    return true;
  };

  const login = {
    login: async ({ email }: { email: string }) => {
      const person = people.get(email);
      if (!person) return { ok: false, kind: "invalid_credentials", reason: "account_not_found" };
      if (!person.mfa) return { ok: true, issued: await enter(person), identity: identityOf(person), previousRevoked: false, rehash: "not_needed" };
      const token = generateSessionToken();
      const expiresAt = Date.now() + 5 * MINUTE;
      challenges.set(token.reveal(), { person, expiresAt, attempts: 0 });
      return { ok: false, kind: "mfa_required", challenge: { token, expiresAt: new Date(expiresAt) }, rehash: "not_needed" };
    },
    logout: async (product: "vistoria", token: string) => {
      const resolved = await sessions.resolveSession(product, token);
      return resolved.ok ? sessions.revokeSession(resolved.principal.sessionId, "logout") : false;
    },
  } as unknown as LoginService;

  const mfaLogin = {
    available: true,
    issueChallenge: vi.fn(),
    verify: async ({ token, proof }: Parameters<MfaLoginService["verify"]>[0]) => {
      const challenge = token ? challenges.get(token) : undefined;
      if (!challenge || Date.now() >= challenge.expiresAt || challenge.attempts >= MFA_CHALLENGE_MAX_ATTEMPTS) {
        return { ok: false, kind: "invalid", reason: "challenge_unusable", challengeEnded: true };
      }
      if (blockedMs) return { ok: false, kind: "rate_limited", scope: "mfa_account", retryAfterMs: blockedMs };
      if (!accepts(proof)) {
        challenge.attempts += 1;
        return { ok: false, kind: "invalid", reason: "invalid_code", challengeEnded: challenge.attempts >= MFA_CHALLENGE_MAX_ATTEMPTS };
      }
      challenges.delete(token!);
      const issued = await enter(challenge.person);
      elevations.set(issued.principal.sessionId, Date.now() + 10 * MINUTE);
      return { ok: true, issued, identity: identityOf(challenge.person), method: proof.type, previousRevoked: false };
    },
  } as unknown as MfaLoginService;

  const mfaElevation = {
    elevate: async (session: { sessionId: string }, { proof }: { proof: { type: string; code: string } }) => {
      if (blockedMs) return { ok: false, kind: "rate_limited", scope: "mfa_account", retryAfterMs: blockedMs };
      if (!accepts(proof)) return { ok: false, kind: "invalid", reason: "invalid_code" };
      const expiresAt = Date.now() + 10 * MINUTE;
      elevations.set(session.sessionId, expiresAt);
      return { ok: true, expiresAt: new Date(expiresAt), method: proof.type, recoveryCodesRemaining: proof.type === "totp" ? null : 9 };
    },
  } as unknown as MfaElevationService;

  const recentMfa = {
    readState: async ({ sessionId, accountId }: { sessionId: string; accountId: string }) => {
      const until = elevations.get(sessionId) ?? 0;
      return { factorActive: byId(accountId).mfa, elevatedUntil: until > Date.now() ? new Date(until) : null };
    },
  };

  const principals: PrincipalLoader = {
    loadPrincipal: async (session) => {
      const membership = fake.memberships.find((m) => m.account_id === session.accountId && m.tenant_id === session.activeTenantId);
      if (!membership) return { ok: false, reason: "tenant_not_selected" };
      return {
        ok: true,
        principal: { type: "TENANT_MEMBER", accountId: session.accountId, sessionId: session.sessionId, tenantId: membership.tenant_id, membershipId: "m", role: membership.role as TenantRole },
      };
    },
  };
  const identityDb = {
    query: async (_text: string, [sessionId, accountId]: unknown[] = []) => {
      const row = fake.sessions.find((s) => s.id === sessionId && s.account_id === accountId && s.revoked_at === null);
      const email = [...people].find(([, person]) => person.id === accountId)?.[0];
      return { rows: row ? [{ account_id: accountId, email, tenant_id: row.active_tenant_id, tenant_display_name: null }] : [], rowCount: row ? 1 : 0 };
    },
  } as Parameters<typeof createSessionIdentityService>[0]["db"];

  const logs: string[] = [];
  const app = await buildApp({
    config: loadConfig({ NODE_ENV: "test", API_LOG_LEVEL: "info", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" }),
    database: null,
    sessions,
    principals,
    login,
    mfaLogin,
    mfaElevation,
    recentMfa,
    sessionIdentity: createSessionIdentityService({ db: identityDb, principals }),
    logDestination: { write: (chunk) => void logs.push(chunk) },
  });
  apps.push(app);

  const jar = new Map<string, string>();
  const requests: Array<{ method: string; url: string; body: string; status: number }> = [];
  let held: { path: string; until: Promise<void> } | null = null;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    // O cookie do desafio tem Path próprio, como no navegador.
    const cookies = [...jar].filter(([name]) => name !== CHALLENGE_COOKIE || url.startsWith("/api/v1/vistoria/auth/mfa"));
    const response = await app.inject({
      method: init.method as "GET",
      url,
      headers: {
        ...(init.headers as Record<string, string>),
        ...(init.method === "GET" ? {} : { origin: ORIGIN }),
        ...(cookies.length ? { cookie: cookies.map(([name, value]) => `${name}=${value}`).join("; ") } : {}),
      },
      ...(init.body ? { payload: init.body as string } : {}),
    });
    for (const cookie of [response.headers["set-cookie"] ?? []].flat()) {
      const [pair = "", ...attributes] = String(cookie).split("; ");
      const [name = "", value = ""] = pair.split("=");
      if (attributes.includes("Max-Age=0")) jar.delete(name);
      else jar.set(name, value);
    }
    requests.push({ method: init.method!, url, body: String(init.body ?? ""), status: response.statusCode });
    if (held && url.includes(held.path)) await held.until;
    return new Response(response.statusCode === 204 ? null : response.body, {
      status: response.statusCode,
      headers: { "content-type": "application/json", ...(response.headers["retry-after"] ? { "retry-after": String(response.headers["retry-after"]) } : {}) },
    });
  });

  const tenants = { X: fake.addTenant("active"), Y: fake.addTenant("active") };
  const person = (email: string, options: { mfa: boolean; role?: TenantRole }) => {
    const { id } = fake.addAccount();
    for (const tenant of [tenants.X, tenants.Y]) fake.addMembership(id, tenant, options.role ?? "SUPER_ADMIN");
    people.set(email, { id, tenantId: tenants.X, mfa: options.mfa });
    return id;
  };
  const holdResponse = (path: string) => {
    let release!: () => void;
    held = { path, until: new Promise((resolve) => (release = resolve)) };
    return () => {
      held = null;
      release();
    };
  };
  return {
    jar, requests, tenants, person, holdResponse, elevations,
    logs: () => logs.join(""),
    block: (ms: number) => void (blockedMs = ms),
    activeSessions: () => fake.sessions.filter((s) => s.revoked_at === null).length,
    deletions: () => requests.filter((r) => r.method === "DELETE").map((r) => r.status),
  };
}

/** Sem banco, a exclusão responde 503 DEPOIS de a política N4 autorizar. */
const AUTHORIZED = "unavailable";

async function openTab() {
  vi.resetModules();
  const [{ createTorresAuthRuntime }, { createTorresAuthBindings }, api, mfa, forms, { torresErrorKind }] = await Promise.all([
    import("@/app/torres/torres-auth-runtime"),
    import("@/app/torres/torres-auth-session"),
    import("@/infra/torres-api"),
    import("@/app/torres/torres-mfa"),
    import("@/app/torres/torres-forms"),
    import("@/core/auth/torres"),
  ]);
  const runtime = createTorresAuthRuntime();
  disposers.push(() => runtime.dispose());
  const bindings = createTorresAuthBindings(runtime, api.createTorresAuthApi());
  const { actions } = bindings;
  const client = api.createTorresApiClient();
  const identify = async () => {
    const state = runtime.controller.getState();
    return state.status === "authenticated" ? actions.getIdentity(state.session) : null;
  };
  /** Operação privilegiada real (N4): exclusão de vistoria. */
  const remove = () => client.request("DELETE", `/vistoria/inspections/${INSPECTION}`, { query: { rowVersion: 1 } });
  const outcome = (promise: Promise<unknown>) =>
    promise.then(() => "ok", (error: unknown) => (error instanceof mfa.TorresElevationCancelledError ? "cancelled" : torresErrorKind(error)));
  const proof = (text: string, type: "totp" | "recovery_code" = "totp") => mfa.toMfaProof(type, text)!;
  const ask = vi.fn<() => Promise<boolean>>(async () => false);
  /** O que a janela de confirmação faz com o código digitado. */
  const confirmWith = (text: string, type?: "totp" | "recovery_code") =>
    ask.mockImplementation(async () => (await mfa.attemptElevation(actions.elevateMfa, proof(text, type))).status === "elevated");
  const withElevation = mfa.createWithElevation({ currentSession: api.currentTorresSession, ask });
  return {
    runtime, actions, identify, ask, confirmWith, remove, outcome, proof, mfa,
    snapshot: () => bindings.getSnapshot(),
    status: () => runtime.controller.getState().status,
    /** Senha; com MFA, para no desafio. */
    password: async (email: string) => {
      await actions.login({ email, password: "senha" });
      return identify();
    },
    /** Código do login: `null` se entrou, ou a mensagem exibida. */
    code: async (text: string, type?: "totp" | "recovery_code") => {
      try {
        await actions.verifyMfa(proof(text, type));
      } catch (error) {
        return forms.describeMfaLoginError(error);
      }
      await identify();
      return null;
    },
    removeElevated: () => outcome(withElevation(remove)),
  };
}

describe("login", () => {
  it("sem MFA: entra só com a senha, sem desafio", async () => {
    const s = await server();
    s.person("a@x.test", { mfa: false });
    const tab = await openTab();
    await tab.runtime.controller.start();
    expect((await tab.password("a@x.test"))!.account.email).toBe("a@x.test");
    expect(tab.snapshot().mfaChallenge).toBeNull();
  });

  it("com TOTP: a senha sozinha não cria sessão; o código cria, e o desafio some", async () => {
    const s = await server();
    const id = s.person("a@x.test", { mfa: true });
    const tab = await openTab();
    await tab.runtime.controller.start();
    expect(await tab.password("a@x.test")).toBeNull();
    expect(tab.status()).toBe("unauthenticated");
    expect(tab.snapshot().mfaChallenge).not.toBeNull();
    expect(s.activeSessions()).toBe(0);
    expect(s.jar.has(SESSION_COOKIE)).toBe(false);

    expect(await tab.code(`${TOTP.slice(0, 3)} ${TOTP.slice(3)}`)).toBeNull();
    expect(tab.status()).toBe("authenticated");
    expect((await tab.identify())!.account.id).toBe(id);
    expect(tab.snapshot().mfaChallenge).toBeNull();
    expect(s.jar.has(CHALLENGE_COOKIE)).toBe(false);
  });

  it("com código de recuperação: entra uma vez; o mesmo código não serve no próximo login", async () => {
    const s = await server();
    s.person("a@x.test", { mfa: true });
    const tab = await openTab();
    await tab.runtime.controller.start();
    await tab.password("a@x.test");
    expect(await tab.code("abcd-2345 wxyz", "recovery_code")).toBeNull();
    expect(JSON.parse(s.requests.filter((r) => r.url.endsWith("/auth/mfa/verify")).at(-1)!.body)).toEqual({ recoveryCode: "abcd2345wxyz" });
    await tab.actions.logout();
    await tab.password("a@x.test");
    expect(await tab.code(RECOVERY, "recovery_code")).toMatch(/Código inválido, já usado/);
    expect(tab.status()).toBe("unauthenticated");
  });

  it("código inválido: continua sem sessão e o certo ainda entra", async () => {
    const s = await server();
    s.person("a@x.test", { mfa: true });
    const tab = await openTab();
    await tab.runtime.controller.start();
    await tab.password("a@x.test");
    expect(await tab.code("000000")).toMatch(/Código inválido/);
    expect(tab.status()).toBe("unauthenticated");
    expect(s.activeSessions()).toBe(0);
    expect(await tab.code(TOTP)).toBeNull();
    expect(tab.status()).toBe("authenticated");
  });

  it("desafio expirado: nem o código certo entra; volta ao login com o motivo", async () => {
    const s = await server();
    s.person("a@x.test", { mfa: true });
    const tab = await openTab();
    await tab.runtime.controller.start();
    await tab.password("a@x.test");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 6 * MINUTE);
    expect(await tab.code(TOTP)).toMatch(/prazo .* terminou/);
    expect(tab.snapshot().mfaChallenge).toBeNull();
    expect(tab.status()).toBe("unauthenticated");
    expect(s.activeSessions()).toBe(0);
  });

  it("limite de tentativas do desafio (o mesmo do backend) e bloqueio da conta com espera informada", async () => {
    const s = await server();
    s.person("a@x.test", { mfa: true });
    const tab = await openTab();
    await tab.runtime.controller.start();
    await tab.password("a@x.test");
    for (let i = 1; i < MFA_CHALLENGE_MAX_ATTEMPTS; i += 1) expect(await tab.code("000000")).toMatch(/Código inválido/);
    expect(await tab.code("000000")).toMatch(/Limite de tentativas/);
    expect(tab.snapshot().mfaChallenge).toBeNull();
    s.block(900_000);
    await tab.password("a@x.test");
    expect(await tab.code(TOTP)).toBe("Muitas tentativas. Aguarde 900 segundos e tente novamente.");
    expect(tab.status()).toBe("unauthenticated");
  });

  it("outra aba entra antes da resposta do código: vale só o que o servidor disser, e o desafio não fica para trás", async () => {
    const s = await server();
    s.person("a@x.test", { mfa: true });
    const b = s.person("b@x.test", { mfa: false });
    const first = await openTab();
    await first.runtime.controller.start();
    await first.password("a@x.test");
    const release = s.holdResponse("/auth/mfa/verify");
    const verifying = first.code(TOTP);
    await vi.waitFor(() => expect(s.requests.some((r) => r.url.endsWith("/auth/mfa/verify"))).toBe(true));
    expect(first.status()).toBe("unauthenticated");
    const second = await openTab();
    await second.runtime.controller.start();
    await second.password("b@x.test");
    release();
    await verifying;
    expect((await first.identify())!.account.id).toBe(b);
    expect(first.snapshot().mfaChallenge).toBeNull();
  });
});

describe("operação privilegiada", () => {
  /** Conta com MFA dentro do sistema, com a elevação do login já vencida. */
  async function signedIn(email = "a@x.test") {
    const s = await server();
    s.person("a@x.test", { mfa: true });
    s.person("b@x.test", { mfa: true });
    const tab = await openTab();
    await tab.runtime.controller.start();
    await tab.password(email);
    expect(await tab.code(TOTP)).toBeNull();
    s.elevations.clear();
    return { s, tab };
  }

  it("logo após o login com MFA: a elevação inicial do servidor vale, sem perguntar", async () => {
    const s = await server();
    s.person("a@x.test", { mfa: true });
    const tab = await openTab();
    await tab.runtime.controller.start();
    await tab.password("a@x.test");
    await tab.code(TOTP);
    expect(await tab.removeElevated()).toBe(AUTHORIZED);
    expect(tab.ask).not.toHaveBeenCalled();
  });

  it("sem elevação: o servidor recusa; cancelar a pergunta não executa nada", async () => {
    const { s, tab } = await signedIn();
    expect(await tab.outcome(tab.remove())).toBe("forbidden");
    expect(await tab.removeElevated()).toBe("cancelled");
    expect(s.deletions()).toEqual([403, 403]);
  });

  it.each([[TOTP, "totp"], [RECOVERY, "recovery_code"]] as const)("confirmação aceita (%s, %s): repete uma vez e executa; a seguinte não pergunta", async (code, type) => {
    const { s, tab } = await signedIn();
    tab.confirmWith(code, type);
    expect(await tab.removeElevated()).toBe(AUTHORIZED);
    expect(s.deletions()).toEqual([403, 503]);
    expect(await tab.removeElevated()).toBe(AUTHORIZED);
    expect(tab.ask).toHaveBeenCalledTimes(1);
  });

  it("código recusado ou limite atingido: mensagem, sem elevação e sem executar", async () => {
    const { s, tab } = await signedIn();
    expect(await tab.mfa.attemptElevation(tab.actions.elevateMfa, tab.proof("000000"))).toEqual({
      status: "refused",
      message: "Código inválido ou já usado. Aguarde um novo código e tente novamente.",
    });
    s.block(60_000);
    expect(await tab.mfa.attemptElevation(tab.actions.elevateMfa, tab.proof(TOTP))).toEqual({
      status: "refused",
      message: "Muitas tentativas. Aguarde 60 segundos e tente novamente.",
    });
    expect(s.elevations.size).toBe(0);
  });

  it("elevação expirada: pergunta de novo", async () => {
    const { tab } = await signedIn();
    tab.confirmWith(TOTP);
    expect(await tab.removeElevated()).toBe(AUTHORIZED);
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 11 * MINUTE);
    expect(await tab.removeElevated()).toBe(AUTHORIZED);
    expect(tab.ask).toHaveBeenCalledTimes(2);
  });

  it("servidor continua exigindo depois da confirmação: recusa, sem laço", async () => {
    const { s, tab } = await signedIn();
    tab.ask.mockResolvedValue(true);
    expect(await tab.removeElevated()).toBe("forbidden");
    expect(s.deletions()).toEqual([403, 403]);
    expect(tab.ask).toHaveBeenCalledTimes(1);
  });

  it("papel sem permissão: recusa direta, sem pedir código", async () => {
    const s = await server();
    s.person("i@x.test", { mfa: true, role: "INSPECTOR" });
    const tab = await openTab();
    await tab.runtime.controller.start();
    await tab.password("i@x.test");
    await tab.code(TOTP);
    tab.confirmWith(TOTP);
    expect(await tab.removeElevated()).toBe("forbidden");
    expect(tab.ask).not.toHaveBeenCalled();
  });

  it("duas operações ao mesmo tempo: uma pergunta só", async () => {
    const { tab } = await signedIn();
    const elevate = vi.fn(async () => (await tab.mfa.attemptElevation(tab.actions.elevateMfa, tab.proof(TOTP))).status === "elevated");
    tab.ask.mockImplementation(elevate);
    const { createWithElevation } = tab.mfa;
    const { currentTorresSession } = await import("@/infra/torres-api");
    const run = createWithElevation({ currentSession: currentTorresSession, ask: tab.ask });
    expect(await Promise.all([tab.outcome(run(tab.remove)), tab.outcome(run(tab.remove))])).toEqual([AUTHORIZED, AUTHORIZED]);
    expect(elevate).toHaveBeenCalledTimes(1);
  });

  it.each(["logout", "empresa", "conta"])("%s: a elevação anterior não vale na sessão nova", async (change) => {
    const { s, tab } = await signedIn();
    tab.confirmWith(TOTP);
    expect(await tab.removeElevated()).toBe(AUTHORIZED);
    tab.ask.mockReset().mockResolvedValue(false);

    if (change === "empresa") {
      await tab.actions.switchTenant(s.tenants.Y);
      await tab.identify();
    } else {
      await tab.actions.logout();
      expect(await tab.outcome(tab.remove())).toBe("session_changed"); // sem sessão nem sai do navegador
      await tab.password(change === "conta" ? "b@x.test" : "a@x.test");
      await tab.code(TOTP);
      for (const id of [...s.elevations.keys()].slice(1)) s.elevations.delete(id); // só a do novo login
    }
    expect(await tab.removeElevated()).toBe("cancelled");
    expect(tab.ask).toHaveBeenCalledTimes(1);
  });

  it.each(["sair", "trocar de empresa"])("%s com a pergunta aberta: a operação não roda na sessão nova, mesmo se confirmada", async (change) => {
    const { s, tab } = await signedIn();
    tab.ask.mockImplementation(async () => {
      if (change === "sair") await tab.actions.logout();
      else {
        await tab.actions.switchTenant(s.tenants.Y);
        await tab.identify();
      }
      return true;
    });
    expect(await tab.removeElevated()).toBe("session_changed");
    expect(s.deletions()).toEqual([403]);
  });

  it("resposta da elevação que chega depois da troca de empresa é descartada e não eleva a sessão nova", async () => {
    const { s, tab } = await signedIn();
    const release = s.holdResponse("/mfa/elevation");
    const late = tab.mfa.attemptElevation(tab.actions.elevateMfa, tab.proof(TOTP));
    await vi.waitFor(() => expect(s.elevations.size).toBe(1));
    await tab.actions.switchTenant(s.tenants.Y);
    await tab.identify();
    release();
    expect(await late).toEqual({ status: "session_lost" });
    expect(await tab.outcome(tab.remove())).toBe("forbidden");
  });

  it("outra aba trocou de conta: a elevação da tela antiga é recusada e não alcança a conta nova", async () => {
    const { s, tab } = await signedIn();
    const second = await openTab();
    await second.runtime.controller.start();
    await second.password("b@x.test");
    await second.code(TOTP);
    s.elevations.clear();
    expect(await tab.mfa.attemptElevation(tab.actions.elevateMfa, tab.proof(TOTP))).toEqual({ status: "session_lost" });
    expect(s.elevations.size).toBe(0);
  });
});

describe("sigilo dos códigos", () => {
  it("não ficam em localStorage, IndexedDB, URL, estado, cache nem log do servidor ou do navegador", async () => {
    const consoles = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level));
    const s = await server();
    s.person("a@x.test", { mfa: true });
    const tab = await openTab();
    await tab.runtime.controller.start();
    await tab.password("a@x.test");
    await tab.code("000111");
    await tab.code(TOTP);
    s.elevations.clear();
    tab.confirmWith(RECOVERY, "recovery_code");
    await tab.removeElevated();

    const places = {
      localStorage: JSON.stringify([...disk]),
      indexedDB: JSON.stringify((await idb.databases()).map(({ name }) => idb.dump(name!))),
      urls: s.requests.map((r) => r.url).join(" "),
      estado: JSON.stringify(tab.snapshot()),
      cache: JSON.stringify(tab.runtime.queryClient.getQueryCache().getAll().map((q) => [q.queryKey, q.state])),
      servidor: s.logs(),
      navegador: JSON.stringify(consoles.flatMap((spy) => spy.mock.calls)),
    };
    for (const [place, content] of Object.entries(places)) {
      for (const secret of [TOTP, "000111", RECOVERY, RECOVERY.toLowerCase()]) expect(content, place).not.toContain(secret);
    }
  });
});
