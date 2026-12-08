import { readFileSync } from "node:fs";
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
  submitLogin,
  tenantLabel,
  tenantsQueryOptions,
  tenantsRetryAction,
  toLoginInput,
  torresRoleLabel,
  validateLoginForm,
} from "@/app/torres/torres-forms";
import { createTorresAuthBindings } from "@/app/torres/torres-auth-session";
import { TorresAuthBusyError, type TorresAuthPort, type TorresSessionResponse, type TorresSessionView } from "@/core/auth/torres";
import { UserRole } from "@/core/rbac/roles";
import { createTorresAuthApi, TorresApiError, type TorresApiErrorKind } from "@/infra/torres-api";

/**
 * P1.4.3.4c.5 — telas mínimas do modo Torres.
 *
 * LIMITAÇÃO: sem renderizador com efeitos e eventos (sem jsdom/Testing Library),
 * NENHUM clique, digitação ou envio real de formulário é executado aqui.
 * - A lógica das telas (validação, envio único, mensagens, consulta de empresas)
 *   está em `torres-forms.ts` e é testada diretamente, com o controlador REAL
 *   (porta HTTP falsa) e erros REAIS do cliente (`TorresApiError`).
 * - As telas são renderizadas com `react-dom/server` (marcação inicial: rótulos,
 *   atributos de acessibilidade, botões, conteúdo por estado). Os manipuladores
 *   `onSubmit`/`onClick` e o carregamento da lista pelo React Query no navegador
 *   ficam cobertos só por leitura de código e typecheck.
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
const platform: TorresSessionView = { ...selecting, principalType: "PLATFORM_ADMIN", tenantSelectionRequired: false };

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

describe("login: validação", () => {
  it("campos obrigatórios e e-mail válido (limites do contrato); senha nunca aparada", () => {
    expect(validateLoginForm({ email: "", password: "" })).toEqual({ email: "Informe o e-mail.", password: "Informe a senha." });
    expect(validateLoginForm({ email: "   ", password: "x" })).toEqual({ email: "Informe o e-mail." });
    for (const email of ["sem-arroba", "a b@c.d", "@exemplo.test", "pessoa@", `${"a".repeat(315)}@b.test`]) {
      expect(validateLoginForm({ email, password: "x" }), email).toEqual({ email: "Informe um e-mail válido." });
    }
    expect(validateLoginForm({ email: ` ${EMAIL} `, password: "  " })).toEqual({});
    expect(toLoginInput({ email: ` ${EMAIL} `, password: " senha " })).toEqual({ email: EMAIL, password: " senha " });
  });
});

describe("login: envio pelo provider (controlador real)", () => {
  it("inválido → nenhuma chamada; válido → login() do provider com exatamente e-mail e senha", async () => {
    const port = fakePort([{ authenticated: false }, member(TENANT_A)]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    const { actions } = createTorresAuthBindings(runtime, createTorresAuthApi());

    expect(await submitLogin({ email: "", password: "" }, actions.login)).toMatchObject({ status: "invalid" });
    expect(port.login).not.toHaveBeenCalled();

    expect(await submitLogin({ email: ` ${EMAIL}`, password: PASSWORD }, actions.login)).toEqual({ status: "signed_in" });
    expect(port.login).toHaveBeenCalledWith({ email: EMAIL, password: PASSWORD }, { signal: expect.any(AbortSignal) });
    expect(runtime.controller.getState().status).toBe("authenticated");
    // A senha não fica no estado, no cache nem na tela autenticada.
    expect(JSON.stringify(runtime.controller.getState())).not.toContain(PASSWORD);
    expect(JSON.stringify(runtime.queryClient.getQueryCache().getAll().map((query) => query.state))).not.toContain(PASSWORD);
    expect(renderApp(runtime)).not.toContain(PASSWORD);
  });

  it("envio único: chamadas repetidas durante o envio são ignoradas", async () => {
    const port = fakePort([{ authenticated: false }, member(TENANT_A)]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    const { actions } = createTorresAuthBindings(runtime, createTorresAuthApi());
    const pending = deferred<TorresSessionView>();
    port.login.mockImplementationOnce(() => pending.promise);

    const flight = createSingleFlight(submitLogin);
    const first = flight.run({ email: EMAIL, password: PASSWORD }, actions.login);
    expect(flight.run({ email: EMAIL, password: PASSWORD }, actions.login)).toBeNull();
    expect(flight.isRunning()).toBe(true);
    pending.resolve(member(TENANT_A));
    expect(await first).toEqual({ status: "signed_in" });
    expect(port.login).toHaveBeenCalledTimes(1);
    expect(flight.isRunning()).toBe(false);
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
    const { actions } = createTorresAuthBindings(runtime, createTorresAuthApi());
    const outcome = await submitLogin({ email: EMAIL, password: PASSWORD }, actions.login);
    expect(outcome).toEqual({ status: "failed", message });
    expect(JSON.stringify(outcome)).not.toMatch(/TESTE_|detalhe interno|senha-que/);
    expect(runtime.controller.getState()).toEqual({ status: "unauthenticated", lastError: null });
  });

  it("rede: resultado desconhecido → controlador consulta a sessão; mensagem de conexão, sem logout", async () => {
    const port = fakePort([member(TENANT_A)]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    port.login.mockRejectedValueOnce(apiError("network"));
    port.getSession.mockRejectedValueOnce(apiError("network"));
    const { actions } = createTorresAuthBindings(runtime, createTorresAuthApi());
    const outcome = await submitLogin({ email: EMAIL, password: PASSWORD }, actions.login);
    expect(outcome).toEqual({ status: "failed", message: describeLoginError(apiError("network")) });
    expect(runtime.controller.getState().status).not.toBe("unauthenticated");
  });

  it("login aceito sem sessão confirmada → mensagem sobre cookies; cancelamento → nada a mostrar", async () => {
    const port = fakePort([{ authenticated: false }]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    const { actions } = createTorresAuthBindings(runtime, createTorresAuthApi());
    const outcome = await submitLogin({ email: EMAIL, password: PASSWORD }, actions.login);
    expect(outcome).toMatchObject({ status: "failed", message: expect.stringContaining("cookies") });
    port.login.mockRejectedValueOnce(apiError("aborted"));
    expect(await submitLogin({ email: EMAIL, password: PASSWORD }, actions.login)).toEqual({ status: "cancelled" });
    expect(describeLoginError(new TorresAuthBusyError())).toBe("Já existe uma operação em andamento. Aguarde.");
    expect(describeLoginError(new Error("algo"))).toBe("Ocorreu um erro inesperado. Tente novamente.");
  });
});

describe("login: tela (react-dom/server)", () => {
  it("rótulos associados, tipos e autocomplete; senha vazia; último erro do estado exibido", async () => {
    const port = fakePort([{ authenticated: false }]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    const markup = renderApp(runtime);
    for (const [label, type, autocomplete] of [["E-mail", "email", "username"], ["Senha", "password", "current-password"]] as const) {
      const labelFor = markup.match(new RegExp(`<label for="([^"]+)">${label}</label>`))?.[1];
      expect(labelFor, label).toBeTruthy();
      expect(markup).toMatch(new RegExp(`<input[^>]*id="${labelFor!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"[^>]*type="${type}"[^>]*autoComplete="${autocomplete}"`));
    }
    expect(markup).toMatch(/<input[^>]*type="password"[^>]*value=""/);
    expect(markup).toMatch(/<button type="submit"[^>]*>Entrar<\/button>/);
    expect(markup).not.toMatch(/role="alert"/); // nada de erro antes de enviar

    port.getSession.mockRejectedValueOnce(apiError("network"));
    await runtime.controller.revalidate();
    expect(renderApp(runtime)).toContain(describeAuthStateError("network"));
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

  it("tela de seleção: só carregamento na renderização inicial (nenhuma requisição na renderização)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const runtime = runtimeWith(fakePort([selecting]));
    await runtime.controller.start();
    const markup = renderApp(runtime);
    expect(markup).toMatch(/<h2[^>]*>Seleção de empresa<\/h2>/);
    expect(markup).toContain("Carregando empresas…");
    expect(markup).toContain(">Sair</button>");
    expect(fetchMock).not.toHaveBeenCalled();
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

  it("durante a troca nada da empresa anterior aparece; depois, a nova área com o novo papel", async () => {
    const port = fakePort([member(TENANT_A)]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    expect(renderApp(runtime)).toContain("Super Admin");

    const confirmation = deferred<TorresSessionResponse>();
    port.getSession.mockImplementationOnce(() => confirmation.promise);
    const switching = runtime.controller.switchTenant(TENANT_B);
    await vi.waitFor(() => expect(runtime.controller.getState().status).toBe("transitioning"));
    const during = renderApp(runtime);
    expect(during).toContain("Atualizando a sessão…");
    expect(during).not.toMatch(/Super Admin|Área da empresa|Sair|11111111/);

    confirmation.resolve(member(TENANT_B, UserRole.INSPECTOR));
    await switching;
    const after = renderApp(runtime);
    expect(after).toContain("Área da empresa");
    expect(after).toContain("Vistoriador");
    expect(after).not.toContain("Super Admin");
  });

  it("mensagens de erro da troca", () => {
    expect(describeSwitchError(apiError("not_found"))).toBe("Esta empresa não está mais disponível para seleção.");
    expect(describeSwitchError(apiError("network"))).toBe("Não foi possível confirmar a troca de empresa. A sessão está sendo verificada.");
    expect(describeSwitchError(new TorresAuthBusyError())).toBe("Já existe uma operação em andamento. Aguarde.");
    expect(describeSwitchError(apiError("aborted"))).toBeNull();
  });
});

describe("áreas autenticadas, logout e estados", () => {
  it("área da empresa: papel, troca de empresa, sair; aviso stale sem deslogar", async () => {
    const port = fakePort([member(TENANT_A, UserRole.INSPECTOR)]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    const markup = renderApp(runtime);
    expect(markup).toContain("Seu papel nesta empresa: <strong>Vistoriador</strong>");
    expect(markup).toContain(">Trocar de empresa</button>");
    expect(markup).toContain(">Sair</button>");
    expect(markup).not.toContain("Sessão possivelmente desatualizada");

    port.getSession.mockRejectedValueOnce(apiError("network"));
    await runtime.controller.revalidate();
    const stale = renderApp(runtime);
    expect(stale).toContain("Sessão possivelmente desatualizada");
    expect(stale).toContain("Área da empresa");
    expect(stale).toContain(">Sair</button>");
  });

  it("área PLATFORM_ADMIN: sem empresa, sem troca de empresa, sem papel de empresa", async () => {
    const runtime = runtimeWith(fakePort([platform]));
    await runtime.controller.start();
    const markup = renderApp(runtime);
    expect(markup).toMatch(/<h2[^>]*>Área da plataforma \(PLATFORM_ADMIN\)<\/h2>/);
    expect(markup).toContain("sem empresa ativa");
    expect(markup).not.toMatch(/Trocar de empresa|Super Admin|Vistoriador|Seu papel nesta empresa/);
    expect(markup).toContain(">Sair</button>");
  });

  it("logout: sucesso leva ao login; falha de rede mantém a sessão e informa", async () => {
    const port = fakePort([member(TENANT_A)]);
    const runtime = runtimeWith(port);
    await runtime.controller.start();
    const { actions } = createTorresAuthBindings(runtime, createTorresAuthApi());

    port.logout.mockRejectedValueOnce(apiError("network"));
    const failure = await actions.logout().catch((caught: unknown) => caught);
    expect(describeLogoutError(failure)).toBe("Não foi possível sair: sem comunicação com o servidor. Sua sessão continua ativa.");
    expect(runtime.controller.getState().status).toBe("authenticated");

    await actions.logout();
    expect(runtime.controller.getState().status).toBe("unauthenticated");
    expect(renderApp(runtime)).toMatch(/<h2[^>]*>Entrar<\/h2>/);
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

describe("isolamento e segurança (código-fonte das telas)", () => {
  const files = ["torres-forms.ts", "torres-screens.tsx", "torres-app.tsx"].map((name) => path.join(SRC, "app/torres", name));

  it("sem logs, armazenamento, Supabase, roteador atual, endereço com dados ou chamadas HTTP diretas", () => {
    for (const file of files) {
      const source = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
      expect(source, file).not.toMatch(/\bconsole\.|\bfetch\(|pushState|location\.(href|assign|search)|createTorresAuthApi|VISTORIA_LOGIN_PATH/);
      expect(source, file).not.toMatch(/\b(localStorage|sessionStorage|indexedDB|document\.cookie|caches\.)/);
      expect(source, file).not.toMatch(/supabase|react-router|infra\/query\/|session-cleanup|finalize-session|runSessionCleanup|@\/(modules|layouts|routes|providers)\//i);
    }
  });
});
