import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTorresAuthController,
  TorresAuthBusyError,
  TorresAuthNotAuthenticatedError,
  TorresAuthSessionNotConfirmedError,
  TORRES_MFA_LOGIN_MAX_ATTEMPTS,
  TorresMfaChallengeEndedError,
  type TorresAuthState,
  type TorresLoginInput,
  type TorresAuthPort,
  type TorresSessionResponse,
  type TorresMfaProof,
  type TorresMfaRequired,
  type TorresSessionView,
  type TorresTenantSwitchResult,
} from "@/core/auth/torres";

/**
 * P1.4.3.4b — controlador da autenticação Torres, com API falsa determinística:
 * cada chamada devolve uma Promise que o teste resolve/rejeita explicitamente
 * (ordem controlada, sem temporizadores reais).
 */

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";

class FakeApiError extends Error {
  readonly kind: string;
  constructor(kind: string) {
    super(kind);
    this.kind = kind;
  }
}

const session = (overrides: Partial<TorresSessionView> = {}): TorresSessionView => ({
  authenticated: true,
  principalType: "TENANT_MEMBER",
  activeTenantId: TENANT_A,
  role: "SUPER_ADMIN",
  tenantSelectionRequired: false,
  mfaVerified: false,
  idleExpiresAt: "2026-12-07T12:30:00.000Z",
  absoluteExpiresAt: "2026-12-08T00:00:00.000Z",
  ...overrides,
});
const switched = (tenantId: string): TorresTenantSwitchResult => ({
  activeTenantId: tenantId,
  idleExpiresAt: "2026-12-07T12:31:00.000Z",
  absoluteExpiresAt: "2026-12-08T00:00:00.000Z",
});

interface Pending<T> {
  signal: AbortSignal | undefined;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function fakeApi() {
  const pending = {
    getSession: [] as Pending<TorresSessionResponse>[],
    switchTenant: [] as (Pending<TorresTenantSwitchResult> & { tenantId: string })[],
    logout: [] as Pending<void>[],
    login: [] as (Pending<TorresSessionView | TorresMfaRequired> & { input: TorresLoginInput })[],
    verifyMfa: [] as (Pending<TorresSessionView> & { proof: TorresMfaProof })[],
  };
  const wire = <T>(signal: AbortSignal | undefined, list: Pending<T>[], extra: object = {}) =>
    new Promise<T>((resolve, reject) => {
      // Como o cliente real: sinal cancelado → erro `aborted`.
      if (signal?.aborted) return reject(new FakeApiError("aborted"));
      signal?.addEventListener("abort", () => reject(new FakeApiError("aborted")), { once: true });
      list.push({ signal, resolve, reject, ...extra } as Pending<T>);
    });
  const api: TorresAuthPort = {
    getSession: vi.fn((options) => wire(options?.signal, pending.getSession)),
    switchTenant: vi.fn((tenantId: string, options) => wire(options?.signal, pending.switchTenant, { tenantId })),
    logout: vi.fn((options) => wire(options?.signal, pending.logout)),
    login: vi.fn((input: TorresLoginInput, options) => wire(options?.signal, pending.login, { input })),
    verifyMfa: vi.fn((proof: TorresMfaProof, options) => wire(options?.signal, pending.verifyMfa, { proof })),
  };
  return { api, pending };
}

/** Deixa as continuações pendentes das Promises rodarem (sem temporizador real). */
const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

function setup(onBoundary?: (event: { reason: string }) => void | Promise<void>) {
  const { api, pending } = fakeApi();
  const log: string[] = [];
  const boundary = vi.fn(async (event: { reason: string }) => {
    log.push(`boundary:${event.reason}`);
    await onBoundary?.(event);
  });
  const controller = createTorresAuthController({ api, onBoundary: boundary });
  const states: TorresAuthState[] = [];
  controller.subscribe((state) => {
    states.push(state);
    log.push(`state:${state.status}`);
  });
  return { api, pending, controller, boundary, states, log };
}

/** Controlador já autenticado na empresa A (SUPER_ADMIN). */
async function authenticated(onBoundary?: (event: { reason: string }) => void | Promise<void>) {
  const s = setup(onBoundary);
  const started = s.controller.start();
  s.pending.getSession.shift()!.resolve(session());
  await started;
  s.log.length = 0;
  s.states.length = 0;
  return s;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("estado inicial e carga", () => {
  it("começa em initializing, sem nenhuma chamada", () => {
    const { controller, api } = setup();
    expect(controller.getState()).toEqual({ status: "initializing" });
    expect(api.getSession).not.toHaveBeenCalled();
    expect(controller.getPendingOperation()).toBeNull();
  });

  it("sessão autenticada → authenticated com a visão da sessão e permissões do papel", async () => {
    const { controller, pending } = setup();
    const started = controller.start();
    pending.getSession.shift()!.resolve(session());
    const state = await started;
    expect(state.status).toBe("authenticated");
    if (state.status !== "authenticated") return;
    expect(state.session).toEqual(session());
    expect(state.stale).toBeNull();
    expect(state.permissions?.role).toBe("SUPER_ADMIN");
    expect(state.permissions?.isSuperAdmin).toBe(true);
  });

  it("sem sessão → unauthenticated", async () => {
    const { controller, pending } = setup();
    const started = controller.start();
    pending.getSession.shift()!.resolve({ authenticated: false });
    expect(await started).toEqual({ status: "unauthenticated", lastError: null });
  });

  it.each(["network", "unavailable", "server", "invalid_response", "rate_limited"])(
    "falha %s na carga → error recuperável (nunca unauthenticated)",
    async (kind) => {
      const { controller, pending } = setup();
      const started = controller.start();
      pending.getSession.shift()!.reject(new FakeApiError(kind));
      expect(await started).toEqual({ status: "error", error: kind });
      // Recuperável: nova revalidação resolve.
      const again = controller.revalidate();
      pending.getSession.shift()!.resolve(session());
      expect((await again).status).toBe("authenticated");
    },
  );

  it("erro desconhecido (não é TorresApiError) → error 'unknown'", async () => {
    const { controller, pending } = setup();
    const started = controller.start();
    pending.getSession.shift()!.reject(new Error("algo"));
    expect(await started).toEqual({ status: "error", error: "unknown" });
  });

  it("401 (sessão inválida) → unauthenticated", async () => {
    const { controller, pending } = setup();
    const started = controller.start();
    pending.getSession.shift()!.reject(new FakeApiError("unauthorized"));
    expect(await started).toEqual({ status: "unauthenticated", lastError: null });
  });
});

describe("revalidação", () => {
  it("falha de rede com sessão conhecida NÃO faz logout: mantém a sessão, marcada como desatualizada", async () => {
    const { controller, pending, boundary } = await authenticated();
    const again = controller.revalidate();
    pending.getSession.shift()!.reject(new FakeApiError("network"));
    const state = await again;
    expect(state.status).toBe("authenticated");
    if (state.status === "authenticated") {
      expect(state.stale).toBe("network");
      expect(state.session.activeTenantId).toBe(TENANT_A);
    }
    expect(boundary).not.toHaveBeenCalled();
    // A próxima revalidação bem-sucedida limpa a marca.
    const fresh = controller.revalidate();
    pending.getSession.shift()!.resolve(session());
    expect(await fresh).toMatchObject({ status: "authenticated", stale: null });
  });

  it("sessão encerrada no servidor → limpeza ('session_ended') ANTES de publicar unauthenticated", async () => {
    const { controller, pending, log } = await authenticated();
    const again = controller.revalidate();
    pending.getSession.shift()!.resolve({ authenticated: false });
    await again;
    expect(log).toEqual(["boundary:session_ended", "state:unauthenticated"]);
  });

  it("empresa diferente detectada (ex.: troca em outra aba) → limpeza 'tenant_changed' antes do novo principal", async () => {
    const { controller, pending, log } = await authenticated();
    const again = controller.revalidate();
    pending.getSession.shift()!.resolve(session({ activeTenantId: TENANT_B, role: "INSPECTOR" }));
    const state = await again;
    expect(log).toEqual(["boundary:tenant_changed", "state:authenticated"]);
    expect(state).toMatchObject({ status: "authenticated", session: { activeTenantId: TENANT_B, role: "INSPECTOR" } });
  });

  it("mesma empresa na revalidação → sem limpeza", async () => {
    const { controller, pending, boundary } = await authenticated();
    const again = controller.revalidate();
    pending.getSession.shift()!.resolve(session());
    await again;
    expect(boundary).not.toHaveBeenCalled();
  });

  it("revalidações simultâneas compartilham UMA requisição e o mesmo resultado", async () => {
    const { controller, pending, api } = setup();
    const a = controller.revalidate();
    const b = controller.revalidate();
    const c = controller.start();
    expect(api.getSession).toHaveBeenCalledTimes(1);
    pending.getSession.shift()!.resolve(session());
    const [sa, sb, sc] = await Promise.all([a, b, c]);
    expect(sa).toBe(sb);
    expect(sb).toBe(sc);
  });

  it("resposta obsoleta: revalidação iniciada ANTES de uma troca não sobrescreve o resultado da troca", async () => {
    const { controller, pending } = await authenticated();
    const old = controller.revalidate(); // leva a sessão da empresa A
    const swap = controller.switchTenant(TENANT_B);
    pending.switchTenant.shift()!.resolve(switched(TENANT_B));
    await flush();
    pending.getSession.pop()!.resolve(session({ activeTenantId: TENANT_B, role: "INSPECTOR" })); // getSession da troca
    await swap;
    // A revalidação antiga chega por último, com a empresa A: descartada.
    pending.getSession.shift()!.resolve(session());
    await old;
    expect(controller.getState()).toMatchObject({ status: "authenticated", session: { activeTenantId: TENANT_B } });
  });
});

describe("troca de empresa", () => {
  it("sucesso: estado só muda após a resposta; principal anterior descartado; papel novo vem de getSession()", async () => {
    const { controller, pending, log, api } = await authenticated();
    const swap = controller.switchTenant(TENANT_B);
    await flush();
    // Enquanto a troca não responde, nada muda.
    expect(controller.getState()).toMatchObject({ status: "authenticated", session: { activeTenantId: TENANT_A } });
    expect(controller.getPendingOperation()).toBe("switch_tenant");
    expect(api.getSession).toHaveBeenCalledTimes(1);

    pending.switchTenant.shift()!.resolve(switched(TENANT_B));
    await flush();
    // Confirmada: principal e permissões anteriores já não existem.
    expect(controller.getState()).toEqual({ status: "transitioning", reason: "tenant_switch" });
    expect(api.getSession).toHaveBeenCalledTimes(2);

    pending.getSession.shift()!.resolve(session({ activeTenantId: TENANT_B, role: "INSPECTOR" }));
    const state = await swap;
    expect(log).toEqual(["state:transitioning", "boundary:tenant_changed", "state:authenticated"]);
    expect(state.status).toBe("authenticated");
    if (state.status === "authenticated") {
      expect(state.session.activeTenantId).toBe(TENANT_B);
      expect(state.permissions?.role).toBe("INSPECTOR");
      expect(state.permissions?.isSuperAdmin).toBe(false);
    }
    expect(controller.getPendingOperation()).toBeNull();
    expect((api.switchTenant as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe(TENANT_B);
  });

  it.each(["not_found", "validation", "forbidden", "rate_limited", "unavailable", "server"])(
    "recusa %s (servidor não trocou) → estado intacto, erro relançado, sem limpeza nem getSession",
    async (kind) => {
      const { controller, pending, boundary, api, states } = await authenticated();
      const before = controller.getState();
      const swap = controller.switchTenant(TENANT_B);
      pending.switchTenant.shift()!.reject(new FakeApiError(kind));
      await expect(swap).rejects.toMatchObject({ kind });
      expect(controller.getState()).toBe(before);
      expect(states).toHaveLength(0);
      expect(boundary).not.toHaveBeenCalled();
      expect(api.getSession).toHaveBeenCalledTimes(1);
    },
  );

  it("falha de rede (resultado desconhecido): descarta o principal, limpa, consulta o servidor e aplica o que ele disser", async () => {
    const { controller, pending, log } = await authenticated();
    const swap = controller.switchTenant(TENANT_B);
    pending.switchTenant.shift()!.reject(new FakeApiError("network"));
    await flush();
    expect(controller.getState()).toEqual({ status: "transitioning", reason: "tenant_switch" });
    pending.getSession.shift()!.resolve(session({ activeTenantId: TENANT_B, role: "INSPECTOR" }));
    await expect(swap).rejects.toMatchObject({ kind: "network" });
    expect(log).toEqual(["state:transitioning", "boundary:tenant_changed", "state:authenticated"]);
    expect(controller.getState()).toMatchObject({ status: "authenticated", session: { activeTenantId: TENANT_B } });
  });

  it("falha de rede e o servidor diz que a troca NÃO aconteceu → volta à empresa A, nunca supõe sucesso", async () => {
    const { controller, pending } = await authenticated();
    const swap = controller.switchTenant(TENANT_B);
    pending.switchTenant.shift()!.reject(new FakeApiError("network"));
    await flush();
    pending.getSession.shift()!.resolve(session());
    await expect(swap).rejects.toMatchObject({ kind: "network" });
    expect(controller.getState()).toMatchObject({ status: "authenticated", session: { activeTenantId: TENANT_A } });
  });

  it("falha de rede na troca E na consulta → error, sem principal (nem da empresa anterior)", async () => {
    const { controller, pending } = await authenticated();
    const swap = controller.switchTenant(TENANT_B);
    pending.switchTenant.shift()!.reject(new FakeApiError("network"));
    await flush();
    pending.getSession.shift()!.reject(new FakeApiError("network"));
    await expect(swap).rejects.toMatchObject({ kind: "network" });
    expect(controller.getState()).toEqual({ status: "error", error: "network" });
  });

  it("401 na troca → consulta o servidor; sessão encerrada → limpeza e unauthenticated", async () => {
    const { controller, pending, log } = await authenticated();
    const swap = controller.switchTenant(TENANT_B);
    pending.switchTenant.shift()!.reject(new FakeApiError("unauthorized"));
    await flush();
    pending.getSession.shift()!.resolve({ authenticated: false });
    await expect(swap).rejects.toMatchObject({ kind: "unauthorized" });
    expect(log).toEqual(["boundary:session_ended", "state:unauthenticated"]);
  });

  it("uma troca por vez: a segunda é recusada sem chamar a API; logout durante a troca também", async () => {
    const { controller, pending, api } = await authenticated();
    const first = controller.switchTenant(TENANT_B);
    await expect(controller.switchTenant(TENANT_A)).rejects.toBeInstanceOf(TorresAuthBusyError);
    await expect(controller.logout()).rejects.toBeInstanceOf(TorresAuthBusyError);
    expect(api.switchTenant).toHaveBeenCalledTimes(1);
    expect(api.logout).not.toHaveBeenCalled();
    pending.switchTenant.shift()!.resolve(switched(TENANT_B));
    await flush();
    pending.getSession.shift()!.resolve(session({ activeTenantId: TENANT_B }));
    await first;
    // Terminada a primeira, uma nova troca é aceita.
    const second = controller.switchTenant(TENANT_A);
    expect(api.switchTenant).toHaveBeenCalledTimes(2);
    pending.switchTenant.shift()!.reject(new FakeApiError("not_found"));
    await expect(second).rejects.toMatchObject({ kind: "not_found" });
  });

  it("revalidação pedida durante a troca espera a troca (não envia o token antigo) e devolve o estado final", async () => {
    const { controller, pending, api } = await authenticated();
    const swap = controller.switchTenant(TENANT_B);
    const during = controller.revalidate();
    expect(api.getSession).toHaveBeenCalledTimes(1);
    pending.switchTenant.shift()!.resolve(switched(TENANT_B));
    await flush();
    pending.getSession.shift()!.resolve(session({ activeTenantId: TENANT_B, role: "INSPECTOR" }));
    await swap;
    expect(await during).toMatchObject({ status: "authenticated", session: { activeTenantId: TENANT_B } });
    expect(api.getSession).toHaveBeenCalledTimes(2);
  });

  it("sem sessão autenticada → TorresAuthNotAuthenticatedError sem chamar a API", async () => {
    const { controller, api } = setup();
    await expect(controller.switchTenant(TENANT_B)).rejects.toBeInstanceOf(TorresAuthNotAuthenticatedError);
    expect(api.switchTenant).not.toHaveBeenCalled();
  });

  it("limpeza que falha → error 'cleanup_failed' sem principal; a próxima transição limpa de novo antes de publicar", async () => {
    let fail = true;
    const { controller, pending, boundary, log } = await authenticated(() => {
      if (fail) throw new Error("cache travado");
    });
    const swap = controller.switchTenant(TENANT_B);
    pending.switchTenant.shift()!.resolve(switched(TENANT_B));
    expect(await swap).toEqual({ status: "error", error: "cleanup_failed" });
    expect(pending.getSession).toHaveLength(0);

    fail = false;
    log.length = 0;
    const again = controller.revalidate();
    pending.getSession.shift()!.resolve(session({ activeTenantId: TENANT_B, role: "INSPECTOR" }));
    await again;
    expect(boundary).toHaveBeenCalledTimes(2);
    expect(log).toEqual(["boundary:tenant_changed", "state:authenticated"]);
  });

  it("falha de rede numa revalidação depois de cleanup_failed não publica principal algum", async () => {
    const { controller, pending } = await authenticated(() => {
      throw new Error("cache travado");
    });
    const swap = controller.switchTenant(TENANT_B);
    pending.switchTenant.shift()!.resolve(switched(TENANT_B));
    await swap;
    const again = controller.revalidate();
    pending.getSession.shift()!.reject(new FakeApiError("network"));
    expect(await again).toEqual({ status: "error", error: "cleanup_failed" });
  });
});

describe("logout", () => {
  it("confirmado (204) → limpeza 'signed_out' e depois unauthenticated", async () => {
    const { controller, pending, log } = await authenticated();
    const out = controller.logout();
    await flush();
    expect(controller.getState().status).toBe("authenticated");
    expect(controller.getPendingOperation()).toBe("logout");
    pending.logout.shift()!.resolve();
    expect(await out).toEqual({ status: "unauthenticated", lastError: null });
    expect(log).toEqual(["boundary:signed_out", "state:unauthenticated"]);
  });

  it.each(["network", "forbidden", "unavailable", "rate_limited"])(
    "falha %s → sessão mantida, erro relançado, sem limpeza",
    async (kind) => {
      const { controller, pending, boundary } = await authenticated();
      const before = controller.getState();
      const out = controller.logout();
      pending.logout.shift()!.reject(new FakeApiError(kind));
      await expect(out).rejects.toMatchObject({ kind });
      expect(controller.getState()).toBe(before);
      expect(boundary).not.toHaveBeenCalled();
    },
  );

  it("dois logouts simultâneos → o segundo é recusado (busy)", async () => {
    const { controller, pending, api } = await authenticated();
    const out = controller.logout();
    await expect(controller.logout()).rejects.toBeInstanceOf(TorresAuthBusyError);
    expect(api.logout).toHaveBeenCalledTimes(1);
    pending.logout.shift()!.resolve();
    await out;
  });
});

describe("isolamento entre empresas e permissões", () => {
  it("permissões nunca sobrevivem à troca: SUPER_ADMIN em A → INSPECTOR em B", async () => {
    const { controller, pending } = await authenticated();
    const before = controller.getState();
    const swap = controller.switchTenant(TENANT_B);
    pending.switchTenant.shift()!.resolve(switched(TENANT_B));
    await flush();
    pending.getSession.shift()!.resolve(session({ activeTenantId: TENANT_B, role: "INSPECTOR" }));
    const after = await swap;
    if (before.status !== "authenticated" || after.status !== "authenticated") throw new Error("estado inesperado");
    expect(after.permissions).not.toBe(before.permissions);
    expect(before.permissions?.isSuperAdmin).toBe(true);
    expect(after.permissions?.isSuperAdmin).toBe(false);
  });

  it.each([
    ["seleção de empresa exigida", session({ activeTenantId: null, role: null, tenantSelectionRequired: true })],
    ["PLATFORM_ADMIN", session({ principalType: "PLATFORM_ADMIN", activeTenantId: null, role: null })],
    ["papel desconhecido", session({ role: "MANAGER" as never })],
  ])("%s → sem permissões de empresa", async (_label, view) => {
    const { controller, pending } = setup();
    const started = controller.start();
    pending.getSession.shift()!.resolve(view);
    expect(await started).toMatchObject({ status: "authenticated", permissions: null });
  });

  it("estado congelado e sem token/cookie; nada em localStorage/sessionStorage/indexedDB", async () => {
    const storage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn() };
    vi.stubGlobal("localStorage", storage);
    vi.stubGlobal("sessionStorage", storage);
    vi.stubGlobal("indexedDB", { open: vi.fn() });
    const { controller, pending } = setup();
    const started = controller.start();
    pending.getSession.shift()!.resolve({ ...session(), token: "nao-devia-ser-guardado" } as TorresSessionView);
    const state = await started;
    expect(Object.isFrozen(state)).toBe(true);
    if (state.status !== "authenticated") throw new Error("estado inesperado");
    expect(Object.isFrozen(state.session)).toBe(true);
    // Campo extra da resposta (ex.: token) nunca entra no estado.
    expect(state.session).not.toHaveProperty("token");
    expect(JSON.stringify(state)).not.toContain("nao-devia-ser-guardado");
    expect(Object.keys(state.session).sort()).toEqual(
      ["absoluteExpiresAt", "activeTenantId", "authenticated", "idleExpiresAt", "mfaVerified", "principalType", "role", "tenantSelectionRequired"],
    );
    expect(storage.setItem).not.toHaveBeenCalled();
    expect(storage.getItem).not.toHaveBeenCalled();
  });
});

describe("cancelamento e descarte", () => {
  it("sinal do chamador já cancelado → requisição cancelada, estado inalterado", async () => {
    const { controller, api } = setup();
    const aborted = new AbortController();
    aborted.abort();
    expect(await controller.start({ signal: aborted.signal })).toEqual({ status: "initializing" });
    expect((api.getSession as ReturnType<typeof vi.fn>).mock.calls[0]![0].signal.aborted).toBe(true);
  });

  it("cancelar a revalidação pelo sinal do chamador não altera o estado", async () => {
    const { controller, pending } = await authenticated();
    const before = controller.getState();
    const caller = new AbortController();
    const again = controller.revalidate({ signal: caller.signal });
    caller.abort();
    expect(await again).toBe(before);
    expect(pending.getSession[0]!.signal?.aborted).toBe(true);
  });

  it("dispose() cancela o que está em andamento e não publica mais nada", async () => {
    const { controller, pending, states } = setup();
    const started = controller.start();
    const signal = pending.getSession[0]!.signal!;
    controller.dispose();
    expect(signal.aborted).toBe(true);
    await started;
    expect(states).toHaveLength(0);
    expect(controller.getState()).toEqual({ status: "initializing" });
  });

  it("unsubscribe interrompe as notificações; um ouvinte com erro não afeta os outros", async () => {
    const { controller, pending } = setup();
    const bad = vi.fn(() => {
      throw new Error("ouvinte quebrado");
    });
    const good = vi.fn();
    controller.subscribe(bad);
    const off = controller.subscribe(good);
    off();
    const other = vi.fn();
    controller.subscribe(other);
    const started = controller.start();
    pending.getSession.shift()!.resolve(session());
    await started;
    expect(good).not.toHaveBeenCalled();
    expect(other).toHaveBeenCalledTimes(1);
  });
});

describe("login (P1.4.3.4b.1)", () => {
  const CREDENTIALS: TorresLoginInput = { email: "pessoa@exemplo.test", password: "senha-secreta-xyz" };

  /** Controlador já sem sessão (carga concluída com `{ authenticated: false }`). */
  async function signedOut() {
    const s = setup();
    const started = s.controller.start();
    s.pending.getSession.shift()!.resolve({ authenticated: false });
    await started;
    s.log.length = 0;
    s.states.length = 0;
    return s;
  }

  it("sucesso: repassa as credenciais; o estado publicado vem de getSession(), não da resposta do login", async () => {
    const { controller, pending, api } = await signedOut();
    const attempt = controller.login(CREDENTIALS);
    expect(controller.getPendingOperation()).toBe("login");
    expect(pending.login[0]!.input).toEqual(CREDENTIALS);
    // A resposta do login diz SUPER_ADMIN em A; a sessão autoritativa diz INSPECTOR em B.
    pending.login.shift()!.resolve(session());
    await flush();
    expect(api.getSession).toHaveBeenCalledTimes(2);
    pending.getSession.shift()!.resolve(session({ activeTenantId: TENANT_B, role: "INSPECTOR" }));
    const state = await attempt;
    expect(state.status).toBe("authenticated");
    if (state.status !== "authenticated") return;
    expect(state.session).toMatchObject({ activeTenantId: TENANT_B, role: "INSPECTOR" });
    // Permissões calculadas do papel da SESSÃO.
    expect(state.permissions?.role).toBe("INSPECTOR");
    expect(state.permissions?.isSuperAdmin).toBe(false);
    expect(controller.getPendingOperation()).toBeNull();
  });

  it("credenciais e qualquer token nunca aparecem no estado publicado", async () => {
    const { controller, pending, states } = await signedOut();
    const attempt = controller.login(CREDENTIALS);
    pending.login.shift()!.resolve({ ...session(), token: "token-secreto" } as TorresSessionView);
    await flush();
    pending.getSession.shift()!.resolve({ ...session(), token: "token-secreto" } as TorresSessionView);
    await attempt;
    const dump = JSON.stringify([controller.getState(), ...states]);
    for (const secret of [CREDENTIALS.email, CREDENTIALS.password, "token-secreto"]) expect(dump).not.toContain(secret);
  });

  it.each([
    ["validation", "erro de validação"],
    ["unauthorized", "credenciais inválidas"],
    ["rate_limited", "limite de tentativas"],
    ["unavailable", "serviço indisponível"],
    ["forbidden", "CSRF/origem recusada"],
  ])("recusa %s (%s) → erro relançado com o kind; estado anterior intacto; sem getSession", async (kind) => {
    const { controller, pending, api, states } = await signedOut();
    const before = controller.getState();
    const attempt = controller.login(CREDENTIALS);
    pending.login.shift()!.reject(new FakeApiError(kind));
    await expect(attempt).rejects.toMatchObject({ kind });
    expect(controller.getState()).toBe(before);
    expect(states).toHaveLength(0);
    expect(api.getSession).toHaveBeenCalledTimes(1);
  });

  it("falha de login com sessão existente NÃO derruba a sessão (o backend não a toca)", async () => {
    const { controller, pending, boundary } = await authenticated();
    const before = controller.getState();
    const attempt = controller.login(CREDENTIALS);
    pending.login.shift()!.reject(new FakeApiError("unauthorized"));
    await expect(attempt).rejects.toMatchObject({ kind: "unauthorized" });
    expect(controller.getState()).toBe(before);
    expect(boundary).not.toHaveBeenCalled();
  });

  it("falha de rede (resultado desconhecido) sem sessão: consulta o servidor; sem sessão → continua sem sessão, nunca vira logout de nada", async () => {
    const { controller, pending } = await signedOut();
    const attempt = controller.login(CREDENTIALS);
    pending.login.shift()!.reject(new FakeApiError("network"));
    await flush();
    pending.getSession.shift()!.resolve({ authenticated: false });
    await expect(attempt).rejects.toMatchObject({ kind: "network" });
    expect(controller.getState()).toEqual({ status: "unauthenticated", lastError: null });
  });

  it("falha de rede mas o servidor CRIOU a sessão → publica a sessão confirmada por getSession()", async () => {
    const { controller, pending } = await signedOut();
    const attempt = controller.login(CREDENTIALS);
    pending.login.shift()!.reject(new FakeApiError("network"));
    await flush();
    pending.getSession.shift()!.resolve(session());
    await expect(attempt).rejects.toMatchObject({ kind: "network" });
    expect(controller.getState()).toMatchObject({ status: "authenticated", session: { activeTenantId: TENANT_A } });
  });

  it("falha de rede no login E na consulta, com sessão anterior → nenhum principal sobrevive (troca de identidade possível)", async () => {
    const { controller, pending, log } = await authenticated();
    const attempt = controller.login(CREDENTIALS);
    pending.login.shift()!.reject(new FakeApiError("network"));
    await flush();
    pending.getSession.shift()!.reject(new FakeApiError("network"));
    await expect(attempt).rejects.toMatchObject({ kind: "network" });
    expect(log).toEqual(["state:transitioning", "boundary:signed_in", "state:error"]);
    expect(controller.getState()).toEqual({ status: "error", error: "network" });
  });

  it("login aceito mas getSession() diz que não há sessão → TorresAuthSessionNotConfirmedError; unauthenticated 'session_not_confirmed'", async () => {
    const { controller, pending } = await signedOut();
    const attempt = controller.login(CREDENTIALS);
    pending.login.shift()!.resolve(session());
    await flush();
    pending.getSession.shift()!.resolve({ authenticated: false });
    const error = await attempt.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TorresAuthSessionNotConfirmedError);
    expect((error as TorresAuthSessionNotConfirmedError).reason).toBeNull();
    expect(controller.getState()).toEqual({ status: "unauthenticated", lastError: "session_not_confirmed" });
  });

  it("login aceito e getSession() com falha de rede → não confirmado (reason 'network'), sem inventar sessão", async () => {
    const { controller, pending } = await signedOut();
    const attempt = controller.login(CREDENTIALS);
    pending.login.shift()!.resolve(session());
    await flush();
    pending.getSession.shift()!.reject(new FakeApiError("network"));
    const error = await attempt.catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TorresAuthSessionNotConfirmedError);
    expect((error as TorresAuthSessionNotConfirmedError).reason).toBe("network");
    expect(controller.getState()).toEqual({ status: "unauthenticated", lastError: "network" });
  });

  it("login com sessão anterior = troca de identidade: descarta o principal e limpa ('signed_in') antes de publicar o novo", async () => {
    const { controller, pending, log } = await authenticated();
    const attempt = controller.login(CREDENTIALS);
    pending.login.shift()!.resolve(session());
    await flush();
    expect(controller.getState()).toEqual({ status: "transitioning", reason: "sign_in" });
    // Mesma empresa e mesmo tipo: ainda assim é outra sessão/identidade, então limpa.
    pending.getSession.shift()!.resolve(session());
    await attempt;
    expect(log).toEqual(["state:transitioning", "boundary:signed_in", "state:authenticated"]);
  });

  it("sem sessão anterior: nenhuma limpeza (não há dados de outra identidade)", async () => {
    const { controller, pending, boundary } = await signedOut();
    const attempt = controller.login(CREDENTIALS);
    pending.login.shift()!.resolve(session());
    await flush();
    pending.getSession.shift()!.resolve(session());
    await attempt;
    expect(boundary).not.toHaveBeenCalled();
  });

  it("cancelamento pelo chamador → erro 'aborted' relançado; estado anterior intacto; sem getSession", async () => {
    const { controller, pending, api } = await signedOut();
    const before = controller.getState();
    const caller = new AbortController();
    const attempt = controller.login(CREDENTIALS, { signal: caller.signal });
    expect(pending.login[0]!.signal?.aborted).toBe(false);
    caller.abort();
    await expect(attempt).rejects.toMatchObject({ kind: "aborted" });
    expect(controller.getState()).toBe(before);
    expect(api.getSession).toHaveBeenCalledTimes(1);
  });

  it("uma operação por vez: login durante troca/logout/login é recusado; troca e logout durante login também", async () => {
    const auth = await authenticated();
    const swap = auth.controller.switchTenant(TENANT_B);
    await expect(auth.controller.login(CREDENTIALS)).rejects.toBeInstanceOf(TorresAuthBusyError);
    auth.pending.switchTenant.shift()!.reject(new FakeApiError("not_found"));
    await expect(swap).rejects.toMatchObject({ kind: "not_found" });

    const { controller, pending, api } = await signedOut();
    const first = controller.login(CREDENTIALS);
    await expect(controller.login(CREDENTIALS)).rejects.toBeInstanceOf(TorresAuthBusyError);
    await expect(controller.logout()).rejects.toBeInstanceOf(TorresAuthBusyError);
    expect(api.login).toHaveBeenCalledTimes(1);
    pending.login.shift()!.reject(new FakeApiError("unauthorized"));
    await expect(first).rejects.toMatchObject({ kind: "unauthorized" });
  });

  it("revalidação durante o login espera o login; revalidação antiga não sobrescreve o resultado", async () => {
    const { controller, pending } = await signedOut();
    const stale = controller.revalidate(); // iniciada antes do login
    const attempt = controller.login(CREDENTIALS);
    const during = controller.revalidate();
    pending.login.shift()!.resolve(session());
    await flush();
    pending.getSession.pop()!.resolve(session({ activeTenantId: TENANT_B })); // getSession do login
    await attempt;
    pending.getSession.shift()!.resolve({ authenticated: false }); // resposta antiga chega por último
    await stale;
    expect(await during).toMatchObject({ status: "authenticated", session: { activeTenantId: TENANT_B } });
    expect(controller.getState()).toMatchObject({ status: "authenticated", session: { activeTenantId: TENANT_B } });
  });
});

describe("login com segundo fator (P1.5.3.6)", () => {
  const CODE: TorresMfaProof = { type: "totp", code: "918273" };
  const required = (ms = 300_000): TorresMfaRequired => ({ authenticated: false, mfaRequired: true, mfaExpiresAt: new Date(Date.now() + ms).toISOString() });

  /** Senha aceita, esperando o código. */
  async function challenged(ms?: number) {
    const s = setup();
    const started = s.controller.start();
    s.pending.getSession.shift()!.resolve({ authenticated: false });
    await started;
    const login = s.controller.login({ email: "a@x.test", password: "senha" });
    s.pending.login.shift()!.resolve(required(ms));
    await login;
    return s;
  }
  const rejected = async (s: Awaited<ReturnType<typeof challenged>>, kind: string) => {
    const verify = s.controller.verifyMfa(CODE);
    s.pending.verifyMfa.shift()!.reject(new FakeApiError(kind));
    return verify.then(() => null, (error: unknown) => error);
  };

  it("senha aceita: desafio pendente, estado continua não autenticado e nada é consultado", async () => {
    const s = await challenged();
    expect(s.controller.getMfaChallenge()).toEqual({ expiresAt: expect.any(String) });
    expect(s.controller.getState()).toEqual({ status: "unauthenticated", lastError: null });
    expect(s.api.getSession).toHaveBeenCalledTimes(1);
  });

  it("código aceito: só getSession() autentica; até lá, não autenticado; o código não é guardado", async () => {
    const s = await challenged();
    const verify = s.controller.verifyMfa(CODE);
    expect(s.controller.getPendingOperation()).toBe("verify_mfa");
    s.pending.verifyMfa.shift()!.resolve(session({ mfaVerified: true }));
    await flush();
    expect(s.controller.getState().status).toBe("unauthenticated");
    s.pending.getSession.shift()!.resolve(session({ mfaVerified: true }));
    expect((await verify).status).toBe("authenticated");
    expect(s.controller.getMfaChallenge()).toBeNull();
    expect(JSON.stringify(s.controller.getState())).not.toContain(CODE.code);
  });

  it("código errado: o desafio continua, sem consultar a sessão; o certo entra depois", async () => {
    const s = await challenged();
    const before = s.controller.getMfaChallenge();
    expect(await rejected(s, "unauthorized")).toMatchObject({ kind: "unauthorized" });
    expect(s.controller.getMfaChallenge()).toBe(before);
    expect(s.api.getSession).toHaveBeenCalledTimes(1);
  });

  it("recusa depois do prazo: desafio encerrado como expirado", async () => {
    const s = await challenged(-1);
    expect(await rejected(s, "unauthorized")).toMatchObject({ name: "TorresMfaChallengeEndedError", reason: "expired" });
    expect(s.controller.getMfaChallenge()).toBeNull();
    await expect(s.controller.verifyMfa(CODE)).rejects.toBeInstanceOf(TorresMfaChallengeEndedError);
    expect(s.api.verifyMfa).toHaveBeenCalledTimes(1);
  });

  it("limite de tentativas do desafio: encerrado na última; 429 e 503 não contam", async () => {
    const s = await challenged();
    expect(await rejected(s, "rate_limited")).toMatchObject({ kind: "rate_limited" });
    expect(await rejected(s, "unavailable")).toMatchObject({ kind: "unavailable" });
    for (let i = 1; i < TORRES_MFA_LOGIN_MAX_ATTEMPTS; i += 1) expect(await rejected(s, "unauthorized")).toMatchObject({ kind: "unauthorized" });
    expect(s.controller.getMfaChallenge()).not.toBeNull();
    expect(await rejected(s, "unauthorized")).toMatchObject({ reason: "too_many_attempts" });
    expect(s.controller.getMfaChallenge()).toBeNull();
  });

  it.each(["network", "server", "invalid_response"])("%s na verificação: resultado desconhecido → pergunta ao servidor e publica o que ele disser", async (kind) => {
    for (const created of [true, false]) {
      const s = await challenged();
      const verify = s.controller.verifyMfa(CODE).catch((error: unknown) => error);
      s.pending.verifyMfa.shift()!.reject(new FakeApiError(kind));
      await flush();
      s.pending.getSession.shift()!.resolve(created ? session() : { authenticated: false });
      expect(await verify).toMatchObject({ kind });
      expect(s.controller.getState().status).toBe(created ? "authenticated" : "unauthenticated");
      expect(s.controller.getMfaChallenge() === null).toBe(created);
    }
  });

  it("aceito mas sem sessão confirmada: não autentica e volta ao login", async () => {
    const s = await challenged();
    const verify = s.controller.verifyMfa(CODE);
    s.pending.verifyMfa.shift()!.resolve(session());
    await flush();
    s.pending.getSession.shift()!.resolve({ authenticated: false });
    await expect(verify).rejects.toBeInstanceOf(TorresAuthSessionNotConfirmedError);
    expect(s.controller.getState().status).toBe("unauthenticated");
    expect(s.controller.getMfaChallenge()).toBeNull();
  });

  it("revalidação (voltar do aplicativo autenticador) preserva o desafio; sessão de outra aba o encerra", async () => {
    const s = await challenged();
    let revalidation = s.controller.revalidate();
    s.pending.getSession.shift()!.resolve({ authenticated: false });
    await revalidation;
    expect(s.controller.getMfaChallenge()).not.toBeNull();
    revalidation = s.controller.revalidate();
    s.pending.getSession.shift()!.resolve(session());
    await revalidation;
    expect(s.controller.getMfaChallenge()).toBeNull();
  });

  it("cancelar avisa os ouvintes e volta ao login; durante a verificação não tem efeito; um código por vez", async () => {
    const s = await challenged();
    const verify = s.controller.verifyMfa(CODE).catch(() => undefined);
    s.controller.cancelMfa();
    expect(s.controller.getMfaChallenge()).not.toBeNull();
    await expect(s.controller.verifyMfa(CODE)).rejects.toBeInstanceOf(TorresAuthBusyError);
    s.pending.verifyMfa.shift()!.reject(new FakeApiError("unauthorized"));
    await verify;
    const listener = vi.fn();
    s.controller.subscribe(listener);
    s.controller.cancelMfa();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(s.controller.getMfaChallenge()).toBeNull();
  });

  it("novo login descarta o desafio anterior, mesmo recusado", async () => {
    const s = await challenged();
    const login = s.controller.login({ email: "b@x.test", password: "outra" }).catch(() => undefined);
    expect(s.controller.getMfaChallenge()).toBeNull();
    s.pending.login.shift()!.reject(new FakeApiError("unauthorized"));
    await login;
    expect(s.controller.getMfaChallenge()).toBeNull();
  });

  it("página descartada durante a verificação: a resposta atrasada não publica nada", async () => {
    const s = await challenged();
    const verify = s.controller.verifyMfa(CODE).catch(() => undefined);
    s.states.length = 0;
    s.controller.dispose();
    await verify;
    expect(s.states).toEqual([]);
    expect(s.controller.getState().status).toBe("unauthenticated");
  });
});
