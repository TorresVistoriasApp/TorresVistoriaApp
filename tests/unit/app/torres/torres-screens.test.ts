import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTorresAuthRuntime, TorresApp, TorresAuthProvider, type TorresAuthRuntime } from "@/app/torres";
import {
  createSingleFlight,
  describeAuthStateError,
  describeLoginError,
  describeLogoutError,
  describeSwitchError,
  describeTenantsError,
  tenantLabel,
  tenantsQueryOptions,
  tenantsRetryAction,
  torresRoleLabel,
} from "@/app/torres/torres-forms";
import { createTorresAppActions } from "@/app/torres/torres-app-contexts";
import { createTorresAuthBindings } from "@/app/torres/torres-auth-session";
import { TorresAuthBusyError, type TorresAuthPort, type TorresSessionResponse, type TorresSessionView } from "@/core/auth/torres";
import { UserRole } from "@/core/rbac/roles";
import { createTorresAuthApi, TorresApiError, type TorresApiErrorKind } from "@/infra/torres-api";

/**
 * Mensagens e operações das telas no modo Torres (P1.4.3.4c.5, P1.5.3.2), com o
 * controlador REAL (porta HTTP falsa) e erros REAIS do cliente.
 */

const SRC = path.resolve(__dirname, "../../../../src");
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const EMAIL = "pessoa@exemplo.test";
const PASSWORD = "senha-que-nao-pode-aparecer-123";
const EXPIRES = { idleExpiresAt: "2026-12-08T20:00:00.000Z", absoluteExpiresAt: "2026-12-09T08:00:00.000Z" };

const member = (tenantId: string, role: UserRole = UserRole.SUPER_ADMIN): TorresSessionView => ({
  authenticated: true,
  principalType: "TENANT_MEMBER",
  activeTenantId: tenantId,
  role,
  tenantSelectionRequired: false,
  mfaVerified: false,
  ...EXPIRES,
});
const selecting: TorresSessionView = { ...member(TENANT_A), activeTenantId: null, role: null, tenantSelectionRequired: true };

const apiError = (kind: TorresApiErrorKind, extra: { retryAfterSeconds?: number; message?: string } = {}) =>
  new TorresApiError({ kind, status: null, code: `TESTE_${kind.toUpperCase()}`, path: "/vistoria/teste", ...extra });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakePort(responses: TorresSessionResponse[]) {
  const queue = [...responses];
  return {
    getSession: vi.fn(async (_options?: { signal?: AbortSignal }) => (queue.length > 1 ? queue.shift()! : queue[0]!)),
    login: vi.fn(async (_input: { email: string; password: string }, _options?: { signal?: AbortSignal }) => member(TENANT_A)),
    verifyMfa: vi.fn(),
    switchTenant: vi.fn(async (tenantId: string, _options?: { signal?: AbortSignal }) => ({ activeTenantId: tenantId, ...EXPIRES })),
    logout: vi.fn(async (_options?: { signal?: AbortSignal }) => undefined),
  } satisfies TorresAuthPort;
}

const runtimes: TorresAuthRuntime[] = [];
function runtimeWith(port: TorresAuthPort) {
  const runtime = createTorresAuthRuntime({ api: port });
  runtimes.push(runtime);
  return runtime;
}

const renderApp = (runtime: TorresAuthRuntime) =>
  renderToStaticMarkup(createElement(TorresAuthProvider, { runtime }, createElement(TorresApp)));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => {
  while (runtimes.length) runtimes.pop()!.dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** As operações que as telas do aplicativo recebem por `useAuth()`, sobre o controlador real. */
function appActions(runtime: TorresAuthRuntime) {
  const errors: string[] = [];
  const bindings = createTorresAuthBindings(runtime, createTorresAuthApi());
  return { errors, ...createTorresAppActions(bindings.actions, (message) => void errors.push(message)) };
}
const failure = (promise: Promise<void>) => promise.then(() => null, (error: Error) => error.message);

describe("login: signIn do contexto do aplicativo (controlador real)", () => {
  it("login() recebe exatamente e-mail (aparado) e senha (intacta); o captcha do fluxo Supabase não é enviado", async () => {
    const port = fakePort([{ authenticated: false }, member(TENANT_A)]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    await appActions(runtime).signIn(` ${EMAIL}`, ` ${PASSWORD} `, "captcha");
    expect(port.login).toHaveBeenCalledWith({ email: EMAIL, password: ` ${PASSWORD} ` }, { signal: expect.any(AbortSignal) });
    expect(runtime.controller.getState().status).toBe("authenticated");
    expect(JSON.stringify(runtime.controller.getState())).not.toContain(PASSWORD);
    expect(JSON.stringify(runtime.queryClient.getQueryCache().getAll().map((query) => query.state))).not.toContain(PASSWORD);
  });

  it("conta com MFA (resposta real do backend): pede o segundo fator, SEM sessão e sem consultar de novo", async () => {
    const fetchMock = vi.fn(async (url: string, _init: RequestInit) =>
      json(url.endsWith("/auth/login") ? { authenticated: false, mfaRequired: true, mfaExpiresAt: EXPIRES.idleExpiresAt } : { authenticated: false }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const runtime = runtimeWith(createTorresAuthApi());
    await runtime.controller.start();
    expect(await failure(appActions(runtime).signIn(EMAIL, PASSWORD))).toBeNull();
    expect(runtime.controller.getMfaChallenge()).toEqual({ expiresAt: EXPIRES.idleExpiresAt });
    expect(runtime.controller.getState()).toEqual({ status: "unauthenticated", lastError: null });
    expect(fetchMock.mock.calls.filter(([url]) => url.endsWith("/vistoria/session"))).toHaveLength(1);
  });

  it.each([
    ["unauthorized", {}, "E-mail ou senha inválidos."],
    ["rate_limited", { retryAfterSeconds: 30 }, "Muitas tentativas. Aguarde 30 segundos e tente novamente."],
    ["rate_limited", {}, "Muitas tentativas. Aguarde um pouco e tente novamente."],
    ["unavailable", {}, "Serviço temporariamente indisponível. Tente novamente em instantes."],
    ["validation", {}, "Verifique o e-mail e a senha informados."],
    ["forbidden", {}, "A requisição foi recusada por segurança. Recarregue a página e tente novamente."],
    ["server", { message: "detalhe interno do servidor" }, "Ocorreu um erro inesperado. Tente novamente."],
    ["http", {}, "Ocorreu um erro inesperado. Tente novamente."],
  ] as const)("erro %s → mensagem própria, sem detalhes internos; estado anterior intacto", async (kind, extra, message) => {
    const port = fakePort([{ authenticated: false }]);
    port.login.mockRejectedValueOnce(apiError(kind, extra));
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    expect(await failure(appActions(runtime).signIn(EMAIL, PASSWORD))).toBe(message);
    expect(runtime.controller.getState()).toEqual({ status: "unauthenticated", lastError: null });
  });

  it("rede: resultado desconhecido → controlador consulta a sessão; mensagem de conexão, sem logout", async () => {
    const port = fakePort([member(TENANT_A)]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    port.login.mockRejectedValueOnce(apiError("network"));
    port.getSession.mockRejectedValueOnce(apiError("network"));
    expect(await failure(appActions(runtime).signIn(EMAIL, PASSWORD))).toBe(describeLoginError(apiError("network")));
    expect(runtime.controller.getState().status).not.toBe("unauthenticated");
  });

  it("login aceito sem sessão confirmada → mensagem sobre cookies; cancelamento → nada a mostrar", async () => {
    const port = fakePort([{ authenticated: false }]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    const { signIn } = appActions(runtime);
    expect(await failure(signIn(EMAIL, PASSWORD))).toContain("cookies");
    port.login.mockRejectedValueOnce(apiError("aborted"));
    expect(await failure(signIn(EMAIL, PASSWORD))).toBeNull();
    expect(describeLoginError(new TorresAuthBusyError())).toBe("Já existe uma operação em andamento. Aguarde.");
    expect(describeLoginError(new Error("algo"))).toBe("Ocorreu um erro inesperado. Tente novamente.");
  });
});

describe("empresas: listTenants pelo React Query do modo Torres", () => {
  it("lista com o sinal do React Query; lista vazia; erro recuperável", async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      json({ tenants: [{ tenantId: TENANT_A, role: "SUPER_ADMIN", displayName: "Empresa A" }, { tenantId: TENANT_B, role: "INSPECTOR", displayName: null }] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const runtime = runtimeWith(fakePort([selecting]));
    const { actions } = createTorresAuthBindings(runtime, createTorresAuthApi());

    const tenants = await runtime.queryClient.fetchQuery(tenantsQueryOptions(actions.listTenants));
    expect(tenants.map(tenantLabel)).toEqual(["Empresa A", `Empresa sem nome (${TENANT_B})`]);
    expect(tenants.map((tenant) => torresRoleLabel(tenant.role))).toEqual(["Super Admin", "Vistoriador"]);
    expect(fetchMock.mock.calls[0]![1].signal).toBeInstanceOf(AbortSignal);

    fetchMock.mockResolvedValueOnce(json({ tenants: [] }));
    await runtime.queryClient.invalidateQueries();
    expect(await runtime.queryClient.fetchQuery(tenantsQueryOptions(actions.listTenants))).toEqual([]);

    fetchMock.mockResolvedValueOnce(json({ error: { code: "UNAVAILABLE", message: "x" } }, 503));
    const error = await runtime.queryClient
      .fetchQuery({ ...tenantsQueryOptions(actions.listTenants), staleTime: 0 })
      .catch((caught: unknown) => caught);
    expect(describeTenantsError(error)).toBe("Serviço temporariamente indisponível. Tente novamente em instantes.");
    expect(tenantsRetryAction(error)).toBe("refetch");
    expect(tenantsRetryAction(apiError("unauthorized"))).toBe("revalidate");
    expect(describeTenantsError(apiError("unauthorized"))).toBe("Sua sessão não é mais válida.");
  });

});

describe("troca de empresa", () => {
  it("troca duplicada é bloqueada (envio único e regra do controlador)", async () => {
    const port = fakePort([member(TENANT_A), member(TENANT_B)]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    const { actions } = createTorresAuthBindings(runtime, createTorresAuthApi());
    const pending = deferred<{ activeTenantId: string; idleExpiresAt: string; absoluteExpiresAt: string }>();
    port.switchTenant.mockImplementationOnce(() => pending.promise);

    const flight = createSingleFlight((tenantId: string) => actions.switchTenant(tenantId));
    const first = flight.run(TENANT_B);
    expect(flight.run(TENANT_B)).toBeNull();
    await expect(actions.switchTenant(TENANT_B)).rejects.toBeInstanceOf(TorresAuthBusyError);
    pending.resolve({ activeTenantId: TENANT_B, ...EXPIRES });
    await first;
    expect(port.switchTenant).toHaveBeenCalledTimes(1);
  });

  it("mensagens de erro da troca", () => {
    expect(describeSwitchError(apiError("not_found"))).toBe("Esta empresa não está mais disponível para seleção.");
    expect(describeSwitchError(apiError("network"))).toBe("Não foi possível confirmar a troca de empresa. A sessão está sendo verificada.");
    expect(describeSwitchError(new TorresAuthBusyError())).toBe("Já existe uma operação em andamento. Aguarde.");
    expect(describeSwitchError(apiError("aborted"))).toBeNull();
  });
});

describe("logout e estados sem aplicativo", () => {
  it("logout: sucesso leva ao login; falha de rede mantém a sessão e informa", async () => {
    const port = fakePort([member(TENANT_A)]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    const { signOut, errors } = appActions(runtime);

    port.logout.mockRejectedValueOnce(apiError("network"));
    await signOut();
    expect(errors).toEqual([describeLogoutError(apiError("network"))]);
    expect(errors[0]).toBe("Não foi possível sair: sem comunicação com o servidor. Sua sessão continua ativa.");
    expect(runtime.controller.getState().status).toBe("authenticated");

    await signOut();
    expect(errors).toHaveLength(1);
    expect(runtime.controller.getState().status).toBe("unauthenticated");
  });

  it("erro recuperável e cleanup_failed: mensagens sem código técnico e sem conteúdo protegido", async () => {
    const port = fakePort([{ authenticated: false }]);
    port.getSession.mockRejectedValueOnce(apiError("unavailable"));
    const errored = runtimeWith(port);
    await errored.controller.start();
    const markup = renderApp(errored);
    expect(markup).toContain(describeAuthStateError("unavailable"));
    expect(markup).toContain("Tentar novamente");
    expect(markup).not.toMatch(/Área da empresa|<form/);

    const blocking = fakePort([member(TENANT_A)]);
    const blocked = createTorresAuthRuntime({ api: blocking });
    runtimes.push(blocked);
    await blocked.controller.start();
    vi.spyOn(blocked.queryClient, "clear").mockImplementationOnce(() => {
      throw new Error("falha simulada");
    });
    await blocked.controller.logout();
    expect(blocked.controller.getState()).toEqual({ status: "error", error: "cleanup_failed" });
    const blockedMarkup = renderApp(blocked);
    expect(blockedMarkup).toContain("Sessão bloqueada");
    expect(blockedMarkup).not.toMatch(/Área da empresa|Super Admin|Sair<\/button>|<form/);
  });
});

describe("segurança (código-fonte do modo Torres)", () => {
  it("sem logs, endereço montado à mão, limpeza paralela ou chamada HTTP direta", () => {
    const dir = path.join(SRC, "app/torres");
    for (const file of readdirSync(dir)) {
      const source = readFileSync(path.join(dir, file), "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      expect(source, file).not.toMatch(/\bconsole\.|\bfetch\(|pushState|location\.(href|assign)|VISTORIA_LOGIN_PATH|runSessionCleanup|finalize-session/);
    }
  });
});
