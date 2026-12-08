import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearTorresQueryCache, createTorresAuthRuntime, type TorresAuthRuntime } from "@/app/torres";
import type { TorresAuthPort, TorresAuthState, TorresSessionResponse, TorresSessionView } from "@/core/auth/torres";
import { queryClient as sharedQueryClient } from "@/infra/query/query-client";
import { UserRole } from "@/core/rbac/roles";

/**
 * P1.4.3.4c.1 — fábrica da instância de autenticação Torres (`src/app/torres`).
 * Usa o controlador REAL; só a porta HTTP é substituída (salvo no teste do
 * cliente real, que substitui apenas o `fetch` global).
 */

const SRC = path.resolve(__dirname, "../../../../src");
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const EMAIL = "pessoa@exemplo.test";
const PASSWORD = "senha-que-nao-pode-aparecer-123";
const KEY = ["torres", "dados-da-empresa"];

function session(tenantId: string | null, role: TorresSessionView["role"] = UserRole.SUPER_ADMIN): TorresSessionView {
  return {
    authenticated: true,
    principalType: "TENANT_MEMBER",
    activeTenantId: tenantId,
    role,
    tenantSelectionRequired: tenantId === null,
    mfaVerified: false,
    idleExpiresAt: "2026-12-07T20:00:00.000Z",
    absoluteExpiresAt: "2026-12-08T08:00:00.000Z",
  };
}

/** Porta falsa: `getSession` devolve a fila de respostas (a última se repete). */
function fakeApi(responses: TorresSessionResponse[]) {
  const queue = [...responses];
  const api = {
    getSession: vi.fn(async () => (queue.length > 1 ? queue.shift()! : queue[0]!)),
    login: vi.fn(async () => session(TENANT_A)),
    switchTenant: vi.fn(async (tenantId: string) => ({
      activeTenantId: tenantId,
      idleExpiresAt: "2026-12-07T20:00:00.000Z",
      absoluteExpiresAt: "2026-12-08T08:00:00.000Z",
    })),
    logout: vi.fn(async () => undefined),
  } satisfies TorresAuthPort;
  return api;
}

const runtimes: TorresAuthRuntime[] = [];
function runtimeWith(api: TorresAuthPort): TorresAuthRuntime {
  const runtime = createTorresAuthRuntime({ api });
  runtimes.push(runtime);
  return runtime;
}

/** Registra, a cada estado publicado, se o cache Torres ainda tinha os dados anteriores. */
function watchPublications(runtime: TorresAuthRuntime) {
  const log: { status: TorresAuthState["status"]; cacheHadData: boolean }[] = [];
  runtime.controller.subscribe((state) => {
    log.push({ status: state.status, cacheHadData: runtime.queryClient.getQueryData(KEY) !== undefined });
  });
  return log;
}

afterEach(() => {
  while (runtimes.length) runtimes.pop()!.dispose();
  sharedQueryClient.removeQueries({ queryKey: KEY });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("createTorresAuthRuntime: criação e instância", () => {
  it("sem porta injetada, usa o cliente HTTP real da Torres API (cookie, sem cache, mesma origem)", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ authenticated: false }), { status: 200, headers: { "Content-Type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const runtime = createTorresAuthRuntime();
    runtimes.push(runtime);

    expect(runtime.controller.getState()).toEqual({ status: "initializing" });
    expect(fetchMock).not.toHaveBeenCalled(); // criar não faz requisição

    await expect(runtime.controller.start()).resolves.toEqual({ status: "unauthenticated", lastError: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/v1/vistoria/session");
    expect(init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store", redirect: "error" });
  });

  it("com porta injetada, usa só ela", async () => {
    const api = fakeApi([session(TENANT_A)]);
    const runtime = runtimeWith(api);
    const state = await runtime.controller.start();
    expect(state.status).toBe("authenticated");
    expect(api.getSession).toHaveBeenCalledTimes(1);
  });

  it("a instância é estável: o mesmo controlador e o mesmo cache em todo acesso; objeto congelado", () => {
    const runtime = runtimeWith(fakeApi([{ authenticated: false }]));
    const { controller, queryClient } = runtime;
    expect(runtime.controller).toBe(controller);
    expect(runtime.queryClient).toBe(queryClient);
    expect(Object.isFrozen(runtime)).toBe(true);
    expect(() => {
      (runtime as { controller: unknown }).controller = null;
    }).toThrow(TypeError);
    expect(runtime.controller).toBe(controller);
  });

  it("sem singleton escondido: cada chamada cria controlador e cache independentes", async () => {
    const first = runtimeWith(fakeApi([session(TENANT_A)]));
    const second = runtimeWith(fakeApi([{ authenticated: false }]));
    expect(first.controller).not.toBe(second.controller);
    expect(first.queryClient).not.toBe(second.queryClient);

    await first.controller.start();
    expect(first.controller.getState().status).toBe("authenticated");
    expect(second.controller.getState()).toEqual({ status: "initializing" });

    first.queryClient.setQueryData(KEY, "a");
    expect(second.queryClient.getQueryData(KEY)).toBeUndefined();
  });

  it("dispose é definitivo e idempotente: para de consultar a API e limpa o cache Torres", async () => {
    const api = fakeApi([session(TENANT_A)]);
    const runtime = runtimeWith(api);
    await runtime.controller.start();
    runtime.queryClient.setQueryData(KEY, "dados");

    runtime.dispose();
    runtime.dispose();

    expect(runtime.queryClient.getQueryData(KEY)).toBeUndefined();
    await runtime.controller.revalidate();
    expect(api.getSession).toHaveBeenCalledTimes(1);
  });
});

describe("isolamento do React Query", () => {
  it("o cache Torres não é o queryClient compartilhado da aplicação Supabase", () => {
    const runtime = runtimeWith(fakeApi([{ authenticated: false }]));
    expect(runtime.queryClient).not.toBe(sharedQueryClient);
  });

  it("uma fronteira limpa só o cache Torres; o compartilhado fica intacto", async () => {
    const runtime = runtimeWith(fakeApi([session(TENANT_A)]));
    await runtime.controller.start();
    sharedQueryClient.setQueryData(KEY, "dado-do-supabase");
    runtime.queryClient.setQueryData(KEY, "dado-torres");

    await runtime.controller.logout();

    expect(runtime.queryClient.getQueryData(KEY)).toBeUndefined();
    expect(sharedQueryClient.getQueryData(KEY)).toBe("dado-do-supabase");
  });

  it("clearTorresQueryCache cancela consultas em andamento: a resposta antiga não volta ao cache", async () => {
    const runtime = runtimeWith(fakeApi([{ authenticated: false }]));
    let resolveFetch!: (value: string) => void;
    const pending = runtime.queryClient
      .fetchQuery({ queryKey: KEY, queryFn: () => new Promise<string>((resolve) => (resolveFetch = resolve)) })
      .catch(() => "cancelada");

    await clearTorresQueryCache(runtime.queryClient);
    resolveFetch("resposta-da-empresa-anterior");

    await expect(pending).resolves.toBe("cancelada");
    expect(runtime.queryClient.getQueryData(KEY)).toBeUndefined();
  });

  it("clearTorresQueryCache esvazia também o cache de mutações", async () => {
    const runtime = runtimeWith(fakeApi([{ authenticated: false }]));
    await runtime.queryClient.getMutationCache().build(runtime.queryClient, { mutationFn: async () => "ok" }).execute(undefined);
    expect(runtime.queryClient.getMutationCache().getAll()).toHaveLength(1);
    await clearTorresQueryCache(runtime.queryClient);
    expect(runtime.queryClient.getMutationCache().getAll()).toHaveLength(0);
  });
});

describe("limpeza na fronteira (motivos reais do controlador)", () => {
  it("tenant_changed (troca de empresa): limpa antes de publicar a empresa nova", async () => {
    const api = fakeApi([session(TENANT_A), session(TENANT_B, UserRole.INSPECTOR)]);
    const runtime = runtimeWith(api);
    await runtime.controller.start();
    runtime.queryClient.setQueryData(KEY, "dados-da-empresa-A");
    const log = watchPublications(runtime);

    const state = await runtime.controller.switchTenant(TENANT_B);

    expect(state.status === "authenticated" && state.session.activeTenantId).toBe(TENANT_B);
    expect(log).toEqual([
      { status: "transitioning", cacheHadData: true }, // principal descartado; limpeza ainda vai rodar
      { status: "authenticated", cacheHadData: false }, // empresa nova só depois da limpeza
    ]);
  });

  it("tenant_changed (empresa diferente detectada na revalidação, ex.: outra aba)", async () => {
    const runtime = runtimeWith(fakeApi([session(TENANT_A), session(TENANT_B)]));
    await runtime.controller.start();
    runtime.queryClient.setQueryData(KEY, "dados-da-empresa-A");
    const log = watchPublications(runtime);

    await runtime.controller.revalidate();

    expect(log).toEqual([{ status: "authenticated", cacheHadData: false }]);
  });

  it("signed_in (login com sessão anterior no navegador): limpa antes do novo principal", async () => {
    const runtime = runtimeWith(fakeApi([session(TENANT_A), session(TENANT_B, UserRole.INSPECTOR)]));
    await runtime.controller.start();
    runtime.queryClient.setQueryData(KEY, "dados-da-identidade-anterior");
    const log = watchPublications(runtime);

    await runtime.controller.login({ email: EMAIL, password: PASSWORD });

    expect(log).toEqual([
      { status: "transitioning", cacheHadData: true },
      { status: "authenticated", cacheHadData: false },
    ]);
  });

  it("signed_out (logout confirmado): limpa antes de publicar não autenticado", async () => {
    const runtime = runtimeWith(fakeApi([session(TENANT_A)]));
    await runtime.controller.start();
    runtime.queryClient.setQueryData(KEY, "dados");
    const log = watchPublications(runtime);

    await runtime.controller.logout();

    expect(log).toEqual([{ status: "unauthenticated", cacheHadData: false }]);
  });

  it("session_ended (servidor diz que a sessão acabou): limpa antes de publicar não autenticado", async () => {
    const runtime = runtimeWith(fakeApi([session(TENANT_A), { authenticated: false }]));
    await runtime.controller.start();
    runtime.queryClient.setQueryData(KEY, "dados");
    const log = watchPublications(runtime);

    await runtime.controller.revalidate();

    expect(log).toEqual([{ status: "unauthenticated", cacheHadData: false }]);
  });

  it("sem fronteira não limpa: carga inicial e revalidação da mesma empresa preservam o cache", async () => {
    const runtime = runtimeWith(fakeApi([session(TENANT_A)]));
    runtime.queryClient.setQueryData(KEY, "dados");
    await runtime.controller.start();
    await runtime.controller.revalidate();
    expect(runtime.queryClient.getQueryData(KEY)).toBe("dados");
  });
});

describe("falha da limpeza → cleanup_failed", () => {
  it("logout confirmado com falha na limpeza: error/cleanup_failed, sem principal; a próxima transição limpa de novo", async () => {
    const runtime = runtimeWith(fakeApi([session(TENANT_A), { authenticated: false }]));
    await runtime.controller.start();
    runtime.queryClient.setQueryData(KEY, "dados");
    const clear = vi.spyOn(runtime.queryClient, "clear").mockImplementationOnce(() => {
      throw new Error("falha simulada ao limpar");
    });

    const afterLogout = await runtime.controller.logout();
    expect(afterLogout).toEqual({ status: "error", error: "cleanup_failed" });
    expect(runtime.queryClient.getQueryData(KEY)).toBe("dados"); // a limpeza não aconteceu

    const recovered = await runtime.controller.revalidate();
    expect(recovered).toEqual({ status: "unauthenticated", lastError: null });
    expect(clear).toHaveBeenCalledTimes(2);
    expect(runtime.queryClient.getQueryData(KEY)).toBeUndefined();
  });

  it("troca de empresa com falha na limpeza: a empresa nova não é publicada", async () => {
    const api = fakeApi([session(TENANT_A), session(TENANT_B)]);
    const runtime = runtimeWith(api);
    await runtime.controller.start();
    vi.spyOn(runtime.queryClient, "cancelQueries").mockRejectedValueOnce(new Error("falha simulada"));
    const log = watchPublications(runtime);

    const state = await runtime.controller.switchTenant(TENANT_B);

    expect(state).toEqual({ status: "error", error: "cleanup_failed" });
    expect(log.map((entry) => entry.status)).toEqual(["transitioning", "error"]);
    expect(api.getSession).toHaveBeenCalledTimes(1); // nem chegou a buscar a sessão nova
  });
});

describe("credenciais", () => {
  it("login: e-mail e senha não aparecem no estado, na instância nem no cache Torres", async () => {
    const api = fakeApi([{ authenticated: false }, session(TENANT_A)]);
    const runtime = runtimeWith(api);
    await runtime.controller.start();

    const state = await runtime.controller.login({ email: EMAIL, password: PASSWORD });

    expect(state.status).toBe("authenticated");
    expect(api.login).toHaveBeenCalledWith({ email: EMAIL, password: PASSWORD }, expect.anything());
    const serializedState = JSON.stringify(state);
    expect(serializedState).not.toContain(PASSWORD);
    expect(serializedState).not.toContain(EMAIL);
    expect(serializedState).not.toMatch(/token|cookie|password/i);
    expect(Object.keys(runtime).sort()).toEqual(["controller", "dispose", "queryClient"]);
    expect(runtime.queryClient.getQueryCache().getAll()).toHaveLength(0);
    expect(runtime.queryClient.getMutationCache().getAll()).toHaveLength(0);
  });
});

describe("isolamento do Supabase (fecho de imports executáveis de src/app/torres)", () => {
  const TORRES_APP = path.join(SRC, "app/torres");
  const entries = readdirSync(TORRES_APP)
    .filter((name) => /\.tsx?$/.test(name))
    .map((name) => path.join(TORRES_APP, name));

  function runtimeClosure(start: string[]): { files: string[]; external: string[] } {
    const files = new Set<string>();
    const external = new Set<string>();
    const resolve = (from: string, spec: string): string | null => {
      const base = spec.startsWith("@/") ? path.join(SRC, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null;
      if (!base) return null;
      for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
        if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
      }
      return null;
    };
    const visit = (file: string) => {
      if (files.has(file)) return;
      files.add(file);
      const code = readFileSync(file, "utf8");
      for (const match of code.matchAll(/(?:^|\n)\s*(?:import|export)\s+(type\s+)?[^;]*?from\s+"([^"]+)"/g)) {
        if (match[1]) continue;
        const resolved = resolve(file, match[2]!);
        if (resolved) visit(resolved);
        else external.add(match[2]!);
      }
      for (const match of code.matchAll(/import\(\s*"([^"]+)"\s*\)|(?:^|\n)\s*import\s+"([^"]+)"/g)) {
        const spec = (match[1] ?? match[2])!;
        const resolved = resolve(file, spec);
        if (resolved) visit(resolved);
        else external.add(spec);
      }
    };
    start.forEach(visit);
    return { files: [...files].map((file) => path.relative(SRC, file).split(path.sep).join("/")), external: [...external] };
  }

  it("não chega ao Supabase, aos providers atuais, ao queryClient compartilhado nem ao session-cleanup", () => {
    const { files, external } = runtimeClosure(entries);
    expect(entries.length).toBeGreaterThanOrEqual(2);
    expect(files.filter((file) => /supabase/i.test(file))).toEqual([]);
    expect(external.filter((spec) => /supabase/i.test(spec))).toEqual([]);
    const forbidden = [
      "infra/query/query-client.ts",
      "core/auth/session-cleanup.ts",
      "core/auth/finalize-session.ts",
      "core/auth/session-context.tsx",
      "core/auth/auth-context.tsx",
      "core/auth/principal-context.tsx",
      "core/auth/user-context.tsx",
      "core/tenant/tenant-context.tsx",
      "core/rbac/permission-context.tsx",
      "providers/app-providers.tsx",
    ];
    expect(files.filter((file) => forbidden.includes(file))).toEqual([]);
    // Só a composição, o núcleo puro (Torres, RBAC e catálogo de planos), o cliente HTTP Torres e sua configuração.
    expect(files.filter((file) => !/^(app\/torres\/|core\/|infra\/torres-api\/|config\/torres-api\.ts$)/.test(file))).toEqual([]);
    expect(files.filter((file) => file.startsWith("core/") && !/^core\/(auth\/torres\/|rbac\/|errors\/app-error\.ts$|subscription\/)/.test(file))).toEqual([]);
    // `react`: provider, contexto e indicador da P1.4.3.4c.3.
    expect(external.sort()).toEqual(["@tanstack/react-query", "react", "zod"]);
  });

  it("não usa armazenamento do navegador nem cookies", () => {
    for (const file of entries) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(/\b(localStorage|sessionStorage|indexedDB|document\.cookie|caches\.)/);
    }
  });
});
