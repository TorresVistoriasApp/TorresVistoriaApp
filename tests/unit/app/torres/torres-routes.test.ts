import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTorresAuthRuntime,
  createTorresLocationStore,
  resolveTorresAccess,
  resolveTorresNavigation,
  TORRES_ROUTE_PATHS,
  TorresApp,
  TorresAuthProvider,
  torresAreaKey,
  type TorresAuthRuntime,
  type TorresLocationWindow,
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
 * P1.4.3.4c.4 — guards e destinos do modo Torres.
 *
 * Os estados vêm do controlador REAL (só a porta HTTP é falsa): nenhum estado é
 * montado à mão. A matriz e a navegação são funções puras. O `TorresApp` é
 * renderizado de verdade com `react-dom/server`, que NÃO executa efeitos: a
 * sincronização do endereço (`replaceState` no efeito) é coberta pelo teste do
 * armazenamento de endereço, e a ligação do efeito em si só por leitura e
 * typecheck (não há jsdom/Testing Library no projeto).
 */

const SRC = path.resolve(__dirname, "../../../../src");
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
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

  it("unauthenticated → login (com o último erro, se houver)", async () => {
    expect(resolveTorresAccess(await stateAfterStart({ authenticated: false }))).toEqual({ screen: "route", route: "login", lastError: null });
    expect(resolveTorresAccess(await stateAfterStart(kindError("unauthorized")))).toEqual({ screen: "route", route: "login", lastError: null });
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

  it("authenticated com tenantSelectionRequired → seleção de empresa", async () => {
    const access = resolveTorresAccess(await stateAfterStart(selecting));
    expect(access).toMatchObject({ screen: "route", route: "tenant-selection", stale: null });
  });

  it("authenticated PLATFORM_ADMIN → área da plataforma (sem empresa)", async () => {
    const access = resolveTorresAccess(await stateAfterStart(platform));
    expect(access).toMatchObject({ screen: "route", route: "platform-home", stale: null });
  });

  it("authenticated com empresa e papel válidos → área da empresa", async () => {
    for (const role of [UserRole.SUPER_ADMIN, UserRole.INSPECTOR]) {
      const access = resolveTorresAccess(await stateAfterStart(member(TENANT_A, role)));
      expect(access).toMatchObject({ screen: "route", route: "tenant-home", stale: null, session: { activeTenantId: TENANT_A, role } });
    }
  });

  it("authenticated stale → mesmo destino, com a indicação; nunca login", async () => {
    const port = fakePort([member(TENANT_A)]);
    const controller = controllerWith(port);
    await controller.start();
    port.getSession.mockRejectedValueOnce(kindError("network"));
    const state = await controller.revalidate();
    expect(resolveTorresAccess(state)).toMatchObject({ screen: "route", route: "tenant-home", stale: "network" });
    expect(torresAreaKey((resolveTorresAccess(state) as { session: TorresSessionView }).session)).toBe(`TENANT_MEMBER:${TENANT_A}`);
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
    const before = resolveTorresNavigation(controller.getState(), "/empresa");
    expect(before).toMatchObject({ redirectTo: null, access: { route: "tenant-home" } });
    const keyA = torresAreaKey((before.access as { session: TorresSessionView }).session);

    const confirmation = deferred<TorresSessionResponse>();
    port.getSession.mockImplementationOnce(() => confirmation.promise);
    const switching = controller.switchTenant(TENANT_B);
    await vi.waitFor(() => expect(controller.getState().status).toBe("transitioning"));

    const during = resolveTorresNavigation(controller.getState(), "/empresa");
    expect(during).toEqual({ access: { screen: "loading", reason: "tenant_switch" }, redirectTo: null });
    expect(JSON.stringify(during)).not.toContain(TENANT_A);

    confirmation.resolve(member(TENANT_B, UserRole.INSPECTOR));
    await switching;
    const after = resolveTorresNavigation(controller.getState(), "/empresa");
    expect(after.access).toMatchObject({ route: "tenant-home", session: { activeTenantId: TENANT_B, role: UserRole.INSPECTOR } });
    expect(JSON.stringify(after)).not.toContain(TENANT_A);
    expect(torresAreaKey((after.access as { session: TorresSessionView }).session)).not.toBe(keyA);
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

  it("sessão encerrada no servidor → login; o endereço protegido é trocado por /login", async () => {
    const port = fakePort([member(TENANT_A), { authenticated: false }]);
    const controller = controllerWith(port);
    await controller.start();
    await controller.revalidate();
    expect(resolveTorresNavigation(controller.getState(), "/empresa")).toEqual({
      access: { screen: "route", route: "login", lastError: null },
      redirectTo: "/login",
    });
  });

  it("logout confirmado → login", async () => {
    const controller = controllerWith(fakePort([member(TENANT_A)]));
    await controller.start();
    await controller.logout();
    expect(resolveTorresNavigation(controller.getState(), "/empresa").redirectTo).toBe("/login");
  });
});

describe("navegação (resolveTorresNavigation): o endereço nunca escolhe o conteúdo", () => {
  it("cada destino aceita só o próprio caminho", async () => {
    const cases: [TorresAuthState, string][] = [
      [await stateAfterStart({ authenticated: false }), "/login"],
      [await stateAfterStart(selecting), "/selecionar-empresa"],
      [await stateAfterStart(member(TENANT_A)), "/empresa"],
      [await stateAfterStart(platform), "/plataforma"],
    ];
    for (const [state, own] of cases) {
      expect(resolveTorresNavigation(state, own).redirectTo, own).toBeNull();
      for (const other of [...Object.values(TORRES_ROUTE_PATHS), "/", "", "/desconhecida", `${own}/`, `${own}/x`, own.toUpperCase()]) {
        if (other === own) continue;
        expect(resolveTorresNavigation(state, other).redirectTo, `${own} ← ${other}`).toBe(own);
      }
    }
  });

  it("acesso direto a destino protegido sem sessão → login, sem nada da área protegida", async () => {
    const state = await stateAfterStart({ authenticated: false });
    for (const protectedPath of ["/empresa", "/plataforma", "/selecionar-empresa"]) {
      expect(resolveTorresNavigation(state, protectedPath)).toEqual({
        access: { screen: "route", route: "login", lastError: null },
        redirectTo: "/login",
      });
    }
  });

  it("acesso direto/recarregamento durante a inicialização → carregamento; o endereço fica para validar depois", () => {
    const state = controllerWith(fakePort([{ authenticated: false }])).getState();
    expect(resolveTorresNavigation(state, "/empresa")).toEqual({ access: { screen: "loading", reason: "initializing" }, redirectTo: null });
  });

  it("membro digitando /plataforma vê a área da empresa; PLATFORM_ADMIN digitando /empresa vê a plataforma", async () => {
    expect(resolveTorresNavigation(await stateAfterStart(member(TENANT_A)), "/plataforma")).toMatchObject({
      access: { route: "tenant-home" },
      redirectTo: "/empresa",
    });
    expect(resolveTorresNavigation(await stateAfterStart(platform), "/empresa")).toMatchObject({
      access: { route: "platform-home" },
      redirectTo: "/plataforma",
    });
  });

  it("query string e fragmento são descartados (nada de sessão no endereço)", async () => {
    const state = await stateAfterStart(member(TENANT_A));
    expect(resolveTorresNavigation(state, "/empresa?token=abc").redirectTo).toBe("/empresa");
    expect(resolveTorresNavigation(state, "/empresa#x").redirectTo).toBe("/empresa");
    for (const target of Object.values(TORRES_ROUTE_PATHS)) expect(target).toMatch(/^\/[a-z-]+$/);
  });

  it("erro e bloqueio não mexem no endereço nem levam ao login", async () => {
    const error = resolveTorresNavigation(await stateAfterStart(kindError("network")), "/empresa");
    expect(error).toEqual({ access: { screen: "error", error: "network" }, redirectTo: null });
  });
});

describe("armazenamento de endereço (createTorresLocationStore)", () => {
  function fakeWindow(initial: string) {
    const events = new EventTarget();
    const url = new URL(initial, "http://localhost");
    const win = {
      location: { pathname: url.pathname, search: url.search, hash: url.hash },
      history: {
        replaceState: vi.fn((_data: unknown, _unused: string, next: string) => {
          const parsed = new URL(next, "http://localhost");
          Object.assign(win.location, { pathname: parsed.pathname, search: parsed.search, hash: parsed.hash });
        }),
      },
      addEventListener: vi.fn((type: "popstate", listener: () => void) => events.addEventListener(type, listener)),
      removeEventListener: vi.fn((type: "popstate", listener: () => void) => events.removeEventListener(type, listener)),
    } satisfies TorresLocationWindow;
    return { win, events };
  }

  it("snapshot = caminho + query + fragmento; replace usa replaceState (sem histórico novo) e avisa", () => {
    const { win } = fakeWindow("/empresa?token=abc#x");
    const store = createTorresLocationStore(win);
    expect(store.getSnapshot()).toBe("/empresa?token=abc#x");
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    store.replace("/login");
    expect(win.history.replaceState).toHaveBeenCalledWith(null, "", "/login");
    expect(store.getSnapshot()).toBe("/login");
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    store.replace("/empresa");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("voltar/avançar (popstate) avisa; a limpeza remove o ouvinte", () => {
    const { win, events } = fakeWindow("/login");
    const store = createTorresLocationStore(win);
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);
    events.dispatchEvent(new Event("popstate"));
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    expect(win.removeEventListener).toHaveBeenCalledWith("popstate", listener);
    events.dispatchEvent(new Event("popstate"));
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("TorresApp renderizado (react-dom/server, sem efeitos)", () => {
  async function render(responses: TorresSessionResponse[], start = true) {
    const runtime = createTorresAuthRuntime({ api: fakePort(responses) });
    runtimes.push(runtime);
    if (start) await runtime.controller.start();
    return renderToStaticMarkup(createElement(TorresAuthProvider, { runtime }, createElement(TorresApp)));
  }

  it("inicialização: só carregamento (e o indicador de desenvolvimento)", async () => {
    const markup = await render([member(TENANT_A)], false);
    expect(markup).toContain("Verificando a sessão");
    expect(markup).toContain("<code>initializing</code>");
    expect(markup).not.toMatch(/Área da empresa|Área da plataforma|Seleção de empresa|Entrar/);
  });

  it("cada destino renderiza só a sua tela; formulário só no login (telas da P1.4.3.4c.5)", async () => {
    const login = await render([{ authenticated: false }]);
    expect(login).toMatch(/<h2[^>]*>Entrar<\/h2>/);
    expect(login).toContain("<form");
    const selection = await render([selecting]);
    expect(selection).toMatch(/<h2[^>]*>Seleção de empresa<\/h2>/);
    const platformMarkup = await render([platform]);
    expect(platformMarkup).toMatch(/<h2[^>]*>Área da plataforma \(PLATFORM_ADMIN\)<\/h2>/);
    const tenant = await render([member(TENANT_A)]);
    expect(tenant).toMatch(/<h2[^>]*>Área da empresa<\/h2>/);
    expect(tenant).toContain("Super Admin");
    for (const markup of [selection, platformMarkup, tenant]) {
      expect(markup).not.toMatch(/<form|<input|Entrar<\/h2>/);
      expect(markup).toContain(">Sair</button>");
    }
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
    expect(markup).not.toMatch(/Área da empresa|<h2[^>]*>Entrar/);
  });
});

describe("isolamento (código-fonte das rotas e da aplicação)", () => {
  const files = ["torres-routes.ts", "torres-app.tsx"].map((name) => path.join(SRC, "app/torres", name));
  const code = (file: string) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");

  it("sem pushState, atribuição de location, armazenamento, runSessionCleanup, limpeza de cache ou Supabase", () => {
    for (const file of files) {
      const source = code(file);
      expect(source, file).not.toMatch(/pushState|location\.(href|assign|replace)\b|location\s*=(?!=)|\.dispose\(|runSessionCleanup|cancelQueries|\.clear\(\)/);
      expect(source, file).not.toMatch(/\b(localStorage|sessionStorage|indexedDB|document\.cookie|caches\.)/);
      expect(source, file).not.toMatch(/supabase|react-router|infra\/query\/|session-cleanup|finalize-session|@\/(modules|layouts|routes|providers)\//i);
    }
  });
});
