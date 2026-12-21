import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTorresAuthRuntime,
  resolveTorresAccess,
  TorresApp,
  TorresAuthProvider,
  torresAreaKey,
  type TorresAuthRuntime,
} from "@/app/torres";
import {
  createTorresAuthController,
  type TorresAuthController,
  type TorresAuthPort,
  type TorresAuthState,
  type TorresSessionResponse,
  type TorresSessionView,
} from "@/core/auth/torres";
import { UserRole } from "@/core/rbac/roles";

/**
 * Porta de entrada do modo Torres (P1.4.3.4c.4, P1.5.3.3): quando o aplicativo
 * pode ser montado.
 *
 * Os estados vêm do controlador REAL (só a porta HTTP é falsa). O roteador e os
 * guards do aplicativo estão em torres-app-routes.test.ts.
 */

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "33333333-3333-4333-8333-333333333333";
const EXPIRES = { idleExpiresAt: "2026-12-08T20:00:00.000Z", absoluteExpiresAt: "2026-12-09T08:00:00.000Z" };

/** Formas reais de `GET /session` (server/src/modules/auth/login/auth.routes.ts). */
const member = (tenantId: string, role: string = UserRole.SUPER_ADMIN): TorresSessionView =>
  ({
    authenticated: true,
    principalType: "TENANT_MEMBER",
    activeTenantId: tenantId,
    role,
    tenantSelectionRequired: false,
    mfaVerified: false,
    ...EXPIRES,
  }) as TorresSessionView;
const selecting: TorresSessionView = {
  authenticated: true,
  principalType: "TENANT_MEMBER",
  activeTenantId: null,
  role: null,
  tenantSelectionRequired: true,
  mfaVerified: false,
  ...EXPIRES,
};
const platform: TorresSessionView = {
  authenticated: true,
  principalType: "PLATFORM_ADMIN",
  activeTenantId: null,
  role: null,
  tenantSelectionRequired: false,
  mfaVerified: true,
  ...EXPIRES,
};

const kindError = (kind: string) => Object.assign(new Error(`falha simulada: ${kind}`), { kind });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function fakePort(responses: TorresSessionResponse[]) {
  const queue = [...responses];
  return {
    getSession: vi.fn(async (_options?: { signal?: AbortSignal }) => (queue.length > 1 ? queue.shift()! : queue[0]!)),
    login: vi.fn(async () => member(TENANT_A)),
    verifyMfa: vi.fn(),
    switchTenant: vi.fn(async (tenantId: string) => ({ activeTenantId: tenantId, ...EXPIRES })),
    logout: vi.fn(async () => undefined),
  } satisfies TorresAuthPort;
}

const controllers: TorresAuthController[] = [];
function controllerWith(port: TorresAuthPort, onBoundary?: () => Promise<void>) {
  const controller = createTorresAuthController({ api: port, ...(onBoundary ? { onBoundary } : {}) });
  controllers.push(controller);
  return controller;
}

/** Estado publicado pelo controlador real depois de `start()` com a resposta indicada. */
async function stateAfterStart(response: TorresSessionResponse | Error): Promise<TorresAuthState> {
  const port = fakePort([{ authenticated: false }]);
  if (response instanceof Error) port.getSession.mockRejectedValueOnce(response);
  else port.getSession.mockResolvedValueOnce(response);
  return controllerWith(port).start();
}

const runtimes: TorresAuthRuntime[] = [];
afterEach(() => {
  while (controllers.length) controllers.pop()!.dispose();
  while (runtimes.length) runtimes.pop()!.dispose();
  vi.restoreAllMocks();
});

describe("matriz de acesso (resolveTorresAccess) com estados reais do controlador", () => {
  it("initializing → carregamento, sem sessão", () => {
    const state = controllerWith(fakePort([{ authenticated: false }])).getState();
    expect(state.status).toBe("initializing");
    expect(resolveTorresAccess(state)).toEqual({ screen: "loading", reason: "initializing" });
  });

  it("unauthenticated → aplicativo sem sessão", async () => {
    expect(resolveTorresAccess(await stateAfterStart({ authenticated: false }))).toEqual({ screen: "app", session: null });
    expect(resolveTorresAccess(await stateAfterStart(kindError("unauthorized")))).toEqual({ screen: "app", session: null });
  });

  it.each(["network", "unavailable", "server", "invalid_response", "rate_limited", "unknown"])(
    "error %s sem principal → erro recuperável (nunca login)",
    async (kind) => {
      const state = await stateAfterStart(kindError(kind));
      expect(state.status).toBe("error");
      expect(resolveTorresAccess(state)).toEqual({ screen: "error", error: kind === "unknown" ? "unknown" : kind });
    },
  );

  it("error cleanup_failed → bloqueio total", async () => {
    const port = fakePort([member(TENANT_A)]);
    const controller = controllerWith(port, async () => {
      throw new Error("limpeza falhou");
    });
    await controller.start();
    await controller.logout();
    expect(controller.getState()).toEqual({ status: "error", error: "cleanup_failed" });
    expect(resolveTorresAccess(controller.getState())).toEqual({ screen: "blocked" });
  });

  it("authenticated com tenantSelectionRequired → aplicativo, com a seleção pendente na sessão", async () => {
    const access = resolveTorresAccess(await stateAfterStart(selecting));
    expect(access).toMatchObject({ screen: "app", session: { tenantSelectionRequired: true, activeTenantId: null } });
  });

  it("authenticated PLATFORM_ADMIN → aplicativo, sem empresa", async () => {
    const access = resolveTorresAccess(await stateAfterStart(platform));
    expect(access).toMatchObject({ screen: "app", session: { principalType: "PLATFORM_ADMIN", activeTenantId: null } });
  });

  it("authenticated com empresa e papel válidos → aplicativo na empresa", async () => {
    for (const role of [UserRole.SUPER_ADMIN, UserRole.INSPECTOR]) {
      const access = resolveTorresAccess(await stateAfterStart(member(TENANT_A, role)));
      expect(access).toMatchObject({ screen: "app", session: { activeTenantId: TENANT_A, role } });
    }
  });

  it("authenticated stale → continua no aplicativo com a mesma sessão; nunca login", async () => {
    const port = fakePort([member(TENANT_A)]);
    const controller = controllerWith(port);
    await controller.start();
    port.getSession.mockRejectedValueOnce(kindError("network"));
    const state = await controller.revalidate();
    expect(state).toMatchObject({ status: "authenticated", stale: "network" });
    expect(resolveTorresAccess(state)).toMatchObject({ screen: "app", session: { activeTenantId: TENANT_A } });
  });

  it.each([
    ["PLATFORM_ADMIN com empresa", { ...platform, activeTenantId: TENANT_A }],
    ["PLATFORM_ADMIN com seleção exigida", { ...platform, tenantSelectionRequired: true }],
    ["membro com seleção exigida e empresa ativa", { ...selecting, activeTenantId: TENANT_A }],
    ["membro sem empresa e sem seleção", { ...selecting, tenantSelectionRequired: false }],
    ["membro com empresa e papel nulo", { ...member(TENANT_A), role: null }],
    ["membro com papel sem interface (sem permissões)", member(TENANT_A, "FINANCIAL")],
  ])("sessão fora do contrato (%s) → erro inconsistent_session (falha fechada)", async (_label, session) => {
    const state = await stateAfterStart(session as TorresSessionView);
    expect(state.status).toBe("authenticated");
    expect(resolveTorresAccess(state)).toEqual({ screen: "error", error: "inconsistent_session" });
  });
});

describe("transições: troca de empresa, novo login e sessão encerrada", () => {
  it("troca de empresa: transitioning não carrega nada da empresa anterior; a nova monta outra área", async () => {
    const port = fakePort([member(TENANT_A)]);
    const controller = controllerWith(port);
    await controller.start();
    const sessionOf = () => (resolveTorresAccess(controller.getState()) as { session: TorresSessionView }).session;
    const keyA = torresAreaKey(sessionOf(), { accountId: ACCOUNT, sessionId: "s1" });

    const confirmation = deferred<TorresSessionResponse>();
    port.getSession.mockImplementationOnce(() => confirmation.promise);
    const switching = controller.switchTenant(TENANT_B);
    await vi.waitFor(() => expect(controller.getState().status).toBe("transitioning"));

    const during = resolveTorresAccess(controller.getState());
    expect(during).toEqual({ screen: "loading", reason: "tenant_switch" });
    expect(JSON.stringify(during)).not.toContain(TENANT_A);

    confirmation.resolve(member(TENANT_B, UserRole.INSPECTOR));
    await switching;
    expect(sessionOf()).toMatchObject({ activeTenantId: TENANT_B, role: UserRole.INSPECTOR });
    const keyB = torresAreaKey(sessionOf(), { accountId: ACCOUNT, sessionId: "s1" });
    expect(keyB).not.toBe(keyA);
    expect(torresAreaKey(sessionOf(), { accountId: "outra-conta", sessionId: "s1" })).not.toBe(keyB);
    // Login novo da mesma conta na mesma empresa: outra árvore.
    expect(torresAreaKey(sessionOf(), { accountId: ACCOUNT, sessionId: "s2" })).not.toBe(keyB);
  });

  it("login com sessão anterior no navegador: transitioning sign_in → carregamento neutro", async () => {
    const port = fakePort([member(TENANT_A)]);
    const controller = controllerWith(port);
    await controller.start();
    const confirmation = deferred<TorresSessionResponse>();
    port.getSession.mockImplementationOnce(() => confirmation.promise);
    const login = controller.login({ email: "outra@exemplo.test", password: "x" });
    await vi.waitFor(() => expect(controller.getState().status).toBe("transitioning"));
    const during = resolveTorresAccess(controller.getState());
    expect(during).toEqual({ screen: "loading", reason: "sign_in" });
    confirmation.resolve(member(TENANT_B));
    await login;
  });

  it("sessão encerrada no servidor → aplicativo sem sessão", async () => {
    const port = fakePort([member(TENANT_A), { authenticated: false }]);
    const controller = controllerWith(port);
    await controller.start();
    await controller.revalidate();
    expect(resolveTorresAccess(controller.getState())).toEqual({ screen: "app", session: null });
  });

  it("logout confirmado → aplicativo sem sessão", async () => {
    const controller = controllerWith(fakePort([member(TENANT_A)]));
    await controller.start();
    await controller.logout();
    expect(resolveTorresAccess(controller.getState())).toEqual({ screen: "app", session: null });
  });
});

describe("TorresApp renderizado (react-dom/server, sem efeitos)", () => {
  async function render(responses: TorresSessionResponse[], start = true) {
    const runtime = createTorresAuthRuntime({ api: fakePort(responses) });
    runtimes.push(runtime);
    if (start) await runtime.controller.start();
    return renderToStaticMarkup(createElement(TorresAuthProvider, { runtime }, createElement(TorresApp)));
  }

  it("inicialização: só carregamento", async () => {
    const markup = await render([member(TENANT_A)], false);
    expect(markup).toContain("Verificando a sessão");
    expect(markup).not.toMatch(/Dashboard|Seleção de empresa|Entrar|<form/);
  });

  it("sessão confirmada sem a identidade: carregamento, sem conteúdo da empresa", async () => {
    const markup = await render([member(TENANT_A)]);
    expect(markup).toContain("Carregando sua conta…");
    expect(markup).not.toMatch(/Dashboard|Configurações|<form/);
  });

  it("erro recuperável e bloqueio: sem conteúdo protegido, com botão de nova tentativa", async () => {
    const port = fakePort([{ authenticated: false }]);
    port.getSession.mockRejectedValueOnce(kindError("network"));
    const errored = createTorresAuthRuntime({ api: port });
    runtimes.push(errored);
    await errored.controller.start();
    const markup = renderToStaticMarkup(createElement(TorresAuthProvider, { runtime: errored }, createElement(TorresApp)));
    expect(markup).toContain("Não foi possível verificar a sessão");
    expect(markup).toContain("Tentar novamente");
    expect(markup).not.toMatch(/Dashboard|<form/);
  });
});
