import { readFileSync } from "node:fs";
import path from "node:path";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTorresAuthRuntime,
  TorresAuthDevStatus,
  TorresAuthProvider,
  useTorresAuth,
  type TorresAuthContextValue,
  type TorresAuthProviderProps,
  type TorresAuthRuntime,
} from "@/app/torres";
import { createTorresAuthBindings, type TorresBrowserEnv, type TorresTenantsApi } from "@/app/torres/torres-auth-session";
import {
  TorresAuthBusyError,
  TorresAuthNotAuthenticatedError,
  type TorresAuthPort,
  type TorresSessionResponse,
  type TorresSessionView,
} from "@/core/auth/torres";
import { UserRole } from "@/core/rbac/roles";
import { queryClient as sharedQueryClient } from "@/infra/query/query-client";
import { createTorresAuthApi, isTorresApiError } from "@/infra/torres-api";

/**
 * P1.4.3.4c.3 — provider React do modo Torres.
 *
 * LIMITAÇÃO: o repositório não tem renderizador com efeitos no ambiente `node`
 * (sem jsdom, happy-dom, Testing Library ou react-test-renderer, e nada pode ser
 * instalado). Por isso:
 * - a lógica do provider (estado, operações, início e revalidação) está em
 *   `createTorresAuthBindings` e é testada aqui diretamente, com o controlador
 *   REAL (só a porta HTTP é falsa) e `EventTarget` reais do Node no lugar de
 *   `window`/`document`;
 * - o StrictMode é reproduzido pela sequência que o React executa no efeito
 *   (montar → limpar → montar), chamando `connect` e a limpeza devolvida;
 * - o provider em si é renderizado de verdade com `react-dom/server`, que NÃO
 *   executa efeitos: prova o contexto, o `QueryClientProvider` e a ausência de
 *   requisições na renderização, mas não a ligação `useEffect(() =>
 *   bindings.connect(...))`, que fica verificada só por leitura e typecheck.
 */

const SRC = path.resolve(__dirname, "../../../../src");
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const PASSWORD = "senha-que-nao-pode-aparecer-123";

function session(tenantId: string | null): TorresSessionView {
  return {
    authenticated: true,
    principalType: "TENANT_MEMBER",
    activeTenantId: tenantId,
    role: UserRole.SUPER_ADMIN,
    tenantSelectionRequired: tenantId === null,
    mfaVerified: false,
    idleExpiresAt: "2026-12-07T20:00:00.000Z",
    absoluteExpiresAt: "2026-12-08T08:00:00.000Z",
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const networkError = () => Object.assign(new Error("falha de rede simulada"), { kind: "network" });

/** Porta falsa: `getSession` devolve a fila de respostas (a última se repete). */
function fakePort(responses: TorresSessionResponse[] = [session(TENANT_A)]) {
  const queue = [...responses];
  return {
    getSession: vi.fn(async (_options?: { signal?: AbortSignal }) => (queue.length > 1 ? queue.shift()! : queue[0]!)),
    login: vi.fn(async (_input: { email: string; password: string }, _options?: { signal?: AbortSignal }) => session(TENANT_A)),
    verifyMfa: vi.fn(),
    switchTenant: vi.fn(async (tenantId: string, _options?: { signal?: AbortSignal }) => ({
      activeTenantId: tenantId,
      idleExpiresAt: "2026-12-07T20:00:00.000Z",
      absoluteExpiresAt: "2026-12-08T08:00:00.000Z",
    })),
    logout: vi.fn(async (_options?: { signal?: AbortSignal }) => undefined),
  } satisfies TorresAuthPort;
}

const runtimes: TorresAuthRuntime[] = [];
function runtimeWith(port: TorresAuthPort): TorresAuthRuntime {
  const runtime = createTorresAuthRuntime({ api: port });
  runtimes.push(runtime);
  return runtime;
}

/** Runtime real com `dispose` (do runtime e do controlador) observáveis. */
function spiedRuntime(port: TorresAuthPort) {
  const real = runtimeWith(port);
  const controllerDispose = vi.fn();
  const runtimeDispose = vi.fn();
  const runtime: TorresAuthRuntime = { ...real, controller: { ...real.controller, dispose: controllerDispose }, dispose: runtimeDispose };
  return { runtime, controllerDispose, runtimeDispose };
}

const fakeTenants = (): TorresTenantsApi & { listTenants: ReturnType<typeof vi.fn> } => ({
  listTenants: vi.fn(async () => []),
  elevateMfa: vi.fn(),
  getIdentity: vi.fn(async () => ({ session: { id: TENANT_A }, account: { id: TENANT_A, email: "a@exemplo.test", name: null }, tenant: null })),
});

function browserEnv(visibilityState: "visible" | "hidden" = "visible") {
  const env = { window: new EventTarget(), document: Object.assign(new EventTarget(), { visibilityState: visibilityState as string }) };
  return env satisfies TorresBrowserEnv;
}

/** Deixa as cadeias de promessas do controlador terminarem. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  while (runtimes.length) runtimes.pop()!.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("entrada: o provider exige o runtime", () => {
  it.each([[undefined], [null], [{}]])("createTorresAuthBindings(%j) → TypeError, sem nada criado", (runtime) => {
    expect(() => createTorresAuthBindings(runtime as unknown as TorresAuthRuntime, fakeTenants())).toThrow(
      /exige o runtime criado por createTorresAuthRuntime/,
    );
  });

  it("sem o cliente de empresas → TypeError", () => {
    const runtime = runtimeWith(fakePort());
    expect(() => createTorresAuthBindings(runtime, undefined as unknown as TorresTenantsApi)).toThrow(/exige o cliente da Torres API/);
  });

  it("TorresAuthProvider renderizado sem runtime → erro (não cria outro runtime)", () => {
    expect(() => renderToStaticMarkup(createElement(TorresAuthProvider, {} as TorresAuthProviderProps))).toThrow(
      /exige o runtime criado por createTorresAuthRuntime/,
    );
  });

  it("criar a ligação não faz requisição nem inicia o controlador", () => {
    const port = fakePort();
    const tenants = fakeTenants();
    const bindings = createTorresAuthBindings(runtimeWith(port), tenants);
    expect(bindings.getSnapshot().state.status).toBe("initializing");
    expect(port.getSession).not.toHaveBeenCalled();
    expect(tenants.listTenants).not.toHaveBeenCalled();
  });
});

describe("estado: useSyncExternalStore sobre controller.subscribe/getState", () => {
  it("snapshot estável enquanto nada muda; acompanha as publicações do controlador", async () => {
    const runtime = runtimeWith(fakePort());
    const bindings = createTorresAuthBindings(runtime, fakeTenants());
    const first = bindings.getSnapshot();
    expect(bindings.getSnapshot()).toBe(first); // mesma referência: sem renderização em laço
    expect(first).toEqual({ state: runtime.controller.getState(), pendingOperation: null, mfaChallenge: null });

    const listener = vi.fn();
    const unsubscribe = bindings.subscribe(listener);
    await runtime.controller.start();
    expect(listener).toHaveBeenCalled();
    const after = bindings.getSnapshot();
    expect(after).not.toBe(first);
    expect(after.state).toBe(runtime.controller.getState());
    expect(after.state.status).toBe("authenticated");

    unsubscribe();
    listener.mockClear();
    await runtime.controller.revalidate();
    expect(listener).not.toHaveBeenCalled();
  });

  it("operação pendente aparece e some (avisando os assinantes), inclusive quando a escrita falha", async () => {
    const port = fakePort();
    const runtime = runtimeWith(port);
    const bindings = createTorresAuthBindings(runtime, fakeTenants());
    await runtime.controller.start();
    const listener = vi.fn();
    bindings.subscribe(listener);

    const pending = deferred<undefined>();
    port.logout.mockImplementationOnce(() => pending.promise);
    const logout = bindings.actions.logout();
    expect(bindings.getSnapshot().pendingOperation).toBe("logout");
    expect(listener).toHaveBeenCalled();
    pending.reject(networkError());
    await expect(logout).rejects.toThrow("falha de rede simulada");
    // Logout não confirmado: estado intacto, nada pendente.
    expect(bindings.getSnapshot()).toMatchObject({ pendingOperation: null, state: { status: "authenticated" } });
  });
});

describe("operações: encaminhadas ao controlador, sem regras duplicadas", () => {
  it("login repassa credenciais e cancelamento; o estado vem do controlador e não guarda a senha", async () => {
    const port = fakePort([{ authenticated: false }, session(TENANT_A)]);
    const runtime = runtimeWith(port);
    const bindings = createTorresAuthBindings(runtime, fakeTenants());
    await runtime.controller.start();

    const abort = new AbortController();
    const input = { email: "pessoa@exemplo.test", password: PASSWORD };
    const state = await bindings.actions.login(input, { signal: abort.signal });
    expect(port.login).toHaveBeenCalledWith(input, { signal: expect.any(AbortSignal) });
    expect(state).toBe(runtime.controller.getState());
    expect(state.status).toBe("authenticated");
    expect(JSON.stringify(bindings.getSnapshot())).not.toContain(PASSWORD);

    // O sinal do chamador chega à porta (ligado ao sinal da operação).
    const slow = deferred<TorresSessionView>();
    port.login.mockImplementationOnce(() => slow.promise);
    const second = bindings.actions.login(input, { signal: abort.signal });
    const forwarded = port.login.mock.calls.at(-1)![1]!.signal!;
    expect(forwarded.aborted).toBe(false);
    abort.abort();
    expect(forwarded.aborted).toBe(true);
    slow.reject(Object.assign(new Error("cancelado"), { kind: "aborted" }));
    await expect(second).rejects.toThrow("cancelado");
  });

  it("switchTenant, revalidate e logout chegam à porta pelo controlador", async () => {
    const port = fakePort([session(TENANT_A), session(TENANT_B)]);
    const runtime = runtimeWith(port);
    const bindings = createTorresAuthBindings(runtime, fakeTenants());
    await runtime.controller.start();

    const switched = await bindings.actions.switchTenant(TENANT_B);
    expect(port.switchTenant).toHaveBeenCalledWith(TENANT_B, { signal: expect.any(AbortSignal) });
    expect(switched.status === "authenticated" && switched.session.activeTenantId).toBe(TENANT_B);

    const calls = port.getSession.mock.calls.length;
    expect(await bindings.actions.revalidate()).toBe(runtime.controller.getState());
    expect(port.getSession).toHaveBeenCalledTimes(calls + 1);

    expect((await bindings.actions.logout()).status).toBe("unauthenticated");
    expect(port.logout).toHaveBeenCalledTimes(1);
  });

  it("as recusas são as do controlador (não reimplementadas)", async () => {
    const port = fakePort([{ authenticated: false }]);
    const runtime = runtimeWith(port);
    const bindings = createTorresAuthBindings(runtime, fakeTenants());
    await runtime.controller.start();
    await expect(bindings.actions.switchTenant(TENANT_B)).rejects.toBeInstanceOf(TorresAuthNotAuthenticatedError);

    const pending = deferred<undefined>();
    port.logout.mockImplementationOnce(() => pending.promise);
    const first = bindings.actions.logout();
    await expect(bindings.actions.logout()).rejects.toBeInstanceOf(TorresAuthBusyError);
    pending.resolve(undefined);
    await first;
  });
});

describe("listTenants: cliente HTTP real (createTorresAuthApi)", () => {
  const tenantsBody = { tenants: [{ tenantId: TENANT_A, role: "SUPER_ADMIN", displayName: "Empresa A" }] };
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });

  it("GET /api/v1/vistoria/session/tenants com o AbortSignal do chamador; sem cache; criar não faz requisição", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => json(tenantsBody));
    vi.stubGlobal("fetch", fetchMock);
    const port = fakePort();
    const bindings = createTorresAuthBindings(runtimeWith(port), createTorresAuthApi());
    expect(fetchMock).not.toHaveBeenCalled();

    const abort = new AbortController();
    const tenants = await bindings.actions.listTenants({ signal: abort.signal });
    expect(tenants).toEqual(tenantsBody.tenants);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toMatch(/\/api\/v1\/vistoria\/session\/tenants$/);
    expect(init).toMatchObject({ method: "GET", credentials: "include" });
    expect(init.signal).toBe(abort.signal);
    expect(port.getSession).not.toHaveBeenCalled(); // não passa pelo controlador

    await bindings.actions.listTenants();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("resposta fora do contrato (Zod) → invalid_response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ tenants: [{ tenantId: "nao-e-uuid", role: "SUPER_ADMIN", displayName: null }] })));
    const bindings = createTorresAuthBindings(runtimeWith(fakePort()), createTorresAuthApi());
    const error = await bindings.actions.listTenants().catch((caught: unknown) => caught);
    expect(isTorresApiError(error) && error.kind).toBe("invalid_response");
  });

  it("repassa exatamente as opções recebidas ao cliente injetado", async () => {
    const tenants = fakeTenants();
    const bindings = createTorresAuthBindings(runtimeWith(fakePort()), tenants);
    const options = { signal: new AbortController().signal };
    await bindings.actions.listTenants(options);
    expect(tenants.listTenants).toHaveBeenCalledWith(options);
  });
});

describe("início e StrictMode (sequência do efeito: montar → limpar → montar)", () => {
  it("start() roda uma vez; remontagens não duplicam a carga inicial nem descartam o runtime", async () => {
    const port = fakePort();
    const initial = deferred<TorresSessionResponse>();
    port.getSession.mockImplementationOnce(() => initial.promise);
    const { runtime, controllerDispose, runtimeDispose } = spiedRuntime(port);
    const bindings = createTorresAuthBindings(runtime, fakeTenants());
    const env = browserEnv();

    const cleanupStrict = bindings.connect(env);
    cleanupStrict(); // StrictMode: limpeza entre as duas montagens
    const cleanupMounted = bindings.connect(env);
    expect(port.getSession).toHaveBeenCalledTimes(1); // a segunda montagem reaproveita a carga em andamento
    expect(port.getSession.mock.calls[0]![0]!.signal!.aborted).toBe(false); // a limpeza não cancelou a carga

    initial.resolve(session(TENANT_A));
    await flush();
    expect(bindings.getSnapshot().state.status).toBe("authenticated");

    // Desmontagem e nova montagem (outra ligação para o MESMO runtime, como um provider remontado).
    cleanupMounted();
    const remounted = createTorresAuthBindings(runtime, fakeTenants());
    const cleanupRemounted = remounted.connect(env);
    await flush();
    expect(port.getSession).toHaveBeenCalledTimes(1);
    cleanupRemounted();

    expect(controllerDispose).not.toHaveBeenCalled();
    expect(runtimeDispose).not.toHaveBeenCalled();
    // O controlador continua vivo depois das limpezas.
    await runtime.controller.revalidate();
    expect(port.getSession).toHaveBeenCalledTimes(2);
  });

  it("depois de uma carga inicial com falha (estado error), montar de novo não reinicia: a recuperação vem dos eventos", async () => {
    const port = fakePort();
    port.getSession.mockRejectedValueOnce(networkError());
    const runtime = runtimeWith(port);
    const bindings = createTorresAuthBindings(runtime, fakeTenants());
    const env = browserEnv();
    bindings.connect(env)();
    await flush();
    expect(bindings.getSnapshot().state).toEqual({ status: "error", error: "network" });

    const cleanup = bindings.connect(env);
    expect(port.getSession).toHaveBeenCalledTimes(1);
    env.window.dispatchEvent(new Event("online"));
    await flush();
    expect(port.getSession).toHaveBeenCalledTimes(2);
    expect(bindings.getSnapshot().state.status).toBe("authenticated");
    cleanup();
  });
});

describe("revalidação automática: foco, visibilidade e online", () => {
  async function connected(visibility: "visible" | "hidden" = "visible", responses?: TorresSessionResponse[]) {
    const port = fakePort(responses);
    const runtime = runtimeWith(port);
    const bindings = createTorresAuthBindings(runtime, fakeTenants());
    const env = browserEnv(visibility);
    const addWindow = vi.spyOn(env.window, "addEventListener");
    const addDocument = vi.spyOn(env.document, "addEventListener");
    const removeWindow = vi.spyOn(env.window, "removeEventListener");
    const removeDocument = vi.spyOn(env.document, "removeEventListener");
    const cleanup = bindings.connect(env);
    await flush();
    return { port, runtime, bindings, env, cleanup, addWindow, addDocument, removeWindow, removeDocument };
  }

  it("instala focus/online (janela) e visibilitychange (documento) e remove os mesmos na limpeza", async () => {
    const { port, env, cleanup, addWindow, addDocument, removeWindow, removeDocument } = await connected();
    expect(addWindow.mock.calls.map(([type]) => type).sort()).toEqual(["focus", "online"]);
    expect(addDocument.mock.calls.map(([type]) => type)).toEqual(["visibilitychange"]);

    cleanup();
    expect(removeWindow.mock.calls).toEqual(addWindow.mock.calls);
    expect(removeDocument.mock.calls).toEqual(addDocument.mock.calls);

    const before = port.getSession.mock.calls.length;
    env.window.dispatchEvent(new Event("focus"));
    env.window.dispatchEvent(new Event("online"));
    env.document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(port.getSession).toHaveBeenCalledTimes(before);
  });

  it("cada evento revalida com o documento visível; eventos simultâneos compartilham a requisição", async () => {
    const { port, env, cleanup } = await connected();
    expect(port.getSession).toHaveBeenCalledTimes(1); // carga inicial

    for (const [target, type] of [["window", "focus"], ["window", "online"], ["document", "visibilitychange"]] as const) {
      const before = port.getSession.mock.calls.length;
      env[target].dispatchEvent(new Event(type));
      await flush();
      expect(port.getSession, type).toHaveBeenCalledTimes(before + 1);
    }

    // Voltar à aba dispara foco e visibilidade juntos: uma requisição só (deduplicação do controlador).
    const before = port.getSession.mock.calls.length;
    env.window.dispatchEvent(new Event("focus"));
    env.document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(port.getSession).toHaveBeenCalledTimes(before + 1);
    cleanup();
  });

  it("documento oculto: nenhum evento revalida; ao ficar visível, revalida", async () => {
    const { port, env, cleanup } = await connected("hidden");
    const before = port.getSession.mock.calls.length;
    env.window.dispatchEvent(new Event("focus"));
    env.window.dispatchEvent(new Event("online"));
    env.document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(port.getSession).toHaveBeenCalledTimes(before);

    env.document.visibilityState = "visible";
    env.document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(port.getSession).toHaveBeenCalledTimes(before + 1);
    cleanup();
  });

  it("falha de rede na revalidação não desloga: sessão marcada como desatualizada", async () => {
    const { port, bindings, env, cleanup } = await connected();
    port.getSession.mockRejectedValueOnce(networkError());
    env.window.dispatchEvent(new Event("focus"));
    await flush();
    const { state } = bindings.getSnapshot();
    expect(state.status).toBe("authenticated");
    expect(state.status === "authenticated" && state.stale).toBe("network");
    cleanup();
  });

  it("falha de rede na carga inicial → error (nunca unauthenticated)", async () => {
    const port = fakePort();
    port.getSession.mockRejectedValueOnce(networkError());
    const bindings = createTorresAuthBindings(runtimeWith(port), fakeTenants());
    const cleanup = bindings.connect(browserEnv());
    await flush();
    expect(bindings.getSnapshot().state).toEqual({ status: "error", error: "network" });
    cleanup();
  });
});

describe("TorresAuthProvider renderizado (react-dom/server: contexto, sem efeitos)", () => {
  it("entrega exatamente runtime.queryClient e o estado do controlador; renderizar não faz requisição", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const port = fakePort();
    const runtime = runtimeWith(port);
    const seen: { client?: QueryClient; auth?: TorresAuthContextValue } = {};
    function Probe() {
      seen.client = useQueryClient();
      seen.auth = useTorresAuth();
      return createElement("span", null, seen.auth.state.status);
    }

    const markup = renderToStaticMarkup(createElement(TorresAuthProvider, { runtime }, createElement(Probe)));
    expect(markup).toBe("<span>initializing</span>");
    expect(seen.client).toBe(runtime.queryClient);
    expect(seen.client).not.toBe(sharedQueryClient);
    expect(seen.auth!.state).toBe(runtime.controller.getState());
    expect(seen.auth!.pendingOperation).toBeNull();
    expect(Object.keys(seen.auth!).sort()).toEqual(
      ["cancelMfa", "elevateMfa", "getIdentity", "listTenants", "login", "logout", "mfaChallenge", "pendingOperation", "revalidate", "state", "switchTenant", "verifyMfa"].sort(),
    );
    expect(port.getSession).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("indicador de desenvolvimento: só a marca do modo, sem dados da sessão", () => {
    const runtime = runtimeWith(fakePort());
    const markup = renderToStaticMarkup(createElement(TorresAuthProvider, { runtime }, createElement(TorresAuthDevStatus)));
    expect(markup).toContain("Modo Torres (desenvolvimento)");
    expect(markup).not.toMatch(/<form|<input|senha|password|initializing/i);
  });

  it("indicador de desenvolvimento não aparece em produção", () => {
    vi.stubEnv("PROD", true);
    try {
      expect(renderToStaticMarkup(createElement(TorresAuthDevStatus))).toBe("");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("useTorresAuth fora do provider → erro", () => {
    function Orphan() {
      useTorresAuth();
      return null;
    }
    expect(() => renderToStaticMarkup(createElement(Orphan))).toThrow(/dentro de TorresAuthProvider/);
  });
});

describe("isolamento e responsabilidades (código-fonte do provider)", () => {
  const files = ["torres-auth-provider.tsx", "torres-auth-session.ts", "torres-auth-context.ts", "torres-auth-dev-status.tsx"].map((name) =>
    path.join(SRC, "app/torres", name),
  );
  const code = (file: string) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");

  it("sem dispose, timers, armazenamento do navegador, runSessionCleanup ou limpeza de cache duplicada", () => {
    for (const file of files) {
      const source = code(file);
      // Chamadas (sem o texto das mensagens de erro).
      expect(source.replace(/"(?:[^"\\]|\\.)*"/g, '""'), file).not.toMatch(/\.dispose\(|setInterval|setTimeout|runSessionCleanup|cancelQueries|\.clear\(\)|new QueryClient|createTorresAuthRuntime\(/);
      expect(source, file).not.toMatch(/\b(localStorage|sessionStorage|indexedDB|document\.cookie|caches\.)/);
      expect(source, file).not.toMatch(/supabase|infra\/query\/|session-cleanup|finalize-session/i);
    }
  });

  it("estado por useSyncExternalStore; ouvintes só no efeito; QueryClientProvider com runtime.queryClient", () => {
    const provider = code(files[0]!);
    expect(provider).toMatch(/useSyncExternalStore\(bindings\.subscribe, bindings\.getSnapshot, bindings\.getSnapshot\)/);
    expect(provider).toMatch(/useEffect\(\(\) => bindings\.connect\(\{ window, document \}\), \[bindings\]\)/);
    expect(provider).toMatch(/<QueryClientProvider client=\{runtime\.queryClient\}>/);
    expect(provider).not.toMatch(/addEventListener/);
  });
});
