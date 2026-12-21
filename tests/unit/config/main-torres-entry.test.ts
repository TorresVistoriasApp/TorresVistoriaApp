import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { StrictMode, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as TorresApp from "@/app/torres";

/**
 * P1.4.3.4c.2 — entrada isolada `src/main-torres.tsx`.
 *
 * Ambiente `node` (sem jsdom): `react-dom/client` e a fábrica são substituídos
 * por dublês para observar o que a entrada faz ao ser carregada; o restante de
 * `@/app/torres` (provider e indicador da P1.4.3.4c.3) é o real, e a árvore
 * entregue ao `render` é renderizada de verdade com `react-dom/server` (sem
 * efeitos: o início do controlador e a revalidação são testados em
 * tests/unit/app/torres/torres-auth-provider.test.ts).
 */

const SRC = path.resolve(__dirname, "../../../src");
const ENTRY = path.join(SRC, "main-torres.tsx");

const mocks = vi.hoisted(() => ({
  createRoot: vi.fn(),
  render: vi.fn(),
  unmount: vi.fn(),
  createTorresAuthRuntime: vi.fn(),
  /** Chamado quando o aplicativo é carregado. */
  appLoaded: vi.fn(),
}));
vi.mock("react-dom/client", () => ({ createRoot: mocks.createRoot }));
vi.mock("@/app/torres", async (importOriginal) => {
  mocks.appLoaded();
  return { ...(await importOriginal<typeof TorresApp>()), createTorresAuthRuntime: mocks.createTorresAuthRuntime };
});

function fakeRuntime() {
  return {
    controller: {
      getState: vi.fn(() => ({ status: "initializing" })),
      getPendingOperation: vi.fn(() => null),
      getMfaChallenge: vi.fn(() => null),
      subscribe: vi.fn(() => () => undefined),
      start: vi.fn(),
      revalidate: vi.fn(),
      dispose: vi.fn(),
    },
    queryClient: new QueryClient(),
    dispose: vi.fn(),
  };
}

const container = { id: "root" };

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.createRoot.mockReturnValue({ render: mocks.render, unmount: mocks.unmount });
  vi.stubGlobal("document", { getElementById: vi.fn((id: string) => (id === "root" ? container : null)) });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("main-torres.tsx: criação do runtime", () => {
  // O aplicativo inteiro é carregado uma vez só, aqui: o prazo é do carregamento, não do que os testes verificam.
  beforeAll(async () => {
    await import("@/app/torres");
  }, 60_000);

  it("cria o runtime UMA vez no carregamento, fora do React, com o cliente real (sem opções), e entrega à árvore", async () => {
    vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
    vi.resetModules();
    const runtime = fakeRuntime();
    mocks.createTorresAuthRuntime.mockReturnValue(runtime);

    await import("@/main-torres");

    // Criado no carregamento do módulo, antes de qualquer renderização.
    expect(mocks.createTorresAuthRuntime).toHaveBeenCalledTimes(1);
    expect(mocks.createTorresAuthRuntime).toHaveBeenCalledWith();
    expect(mocks.createTorresAuthRuntime.mock.invocationCallOrder[0]).toBeLessThan(mocks.render.mock.invocationCallOrder[0]!);
    expect(mocks.createRoot).toHaveBeenCalledWith(container);
    expect(mocks.render).toHaveBeenCalledTimes(1);

    const element = mocks.render.mock.calls[0]![0] as ReactElement<{ children: ReactElement<{ runtime: unknown }> }>;
    expect(element.type).toBe(StrictMode);
    expect(isValidElement(element.props.children)).toBe(true);
    // O provider recebe exatamente a instância criada pela fábrica (mesmo registro de módulos da entrada).
    const { TorresAuthProvider } = await import("@/app/torres");
    expect(element.props.children.type).toBe(TorresAuthProvider);
    expect(element.props.children.props.runtime).toBe(runtime);

    // Várias renderizações (como remontagens) reutilizam a mesma instância: nada é recriado.
    const markup = renderToStaticMarkup(element);
    renderToStaticMarkup(element);
    renderToStaticMarkup(element);
    expect(mocks.createTorresAuthRuntime).toHaveBeenCalledTimes(1);
    expect(markup).toContain("Verificando a sessão…");
    expect(runtime.controller.getState).toHaveBeenCalled();
    // Tela transitória: não simula login nem área autenticada.
    expect(markup).not.toMatch(/senha|password|<form|<input/i);

    // Nenhum descarte e nenhuma desmontagem. Renderizar não faz requisição: o
    // controlador só é iniciado pelo efeito do provider (fora do SSR).
    expect(runtime.dispose).not.toHaveBeenCalled();
    expect(runtime.controller.dispose).not.toHaveBeenCalled();
    expect(runtime.controller.start).not.toHaveBeenCalled();
    expect(runtime.controller.revalidate).not.toHaveBeenCalled();
    expect(mocks.unmount).not.toHaveBeenCalled();

    // O módulo já carregado não roda de novo: continua uma instância por carregamento.
    await import("@/main-torres");
    expect(mocks.createTorresAuthRuntime).toHaveBeenCalledTimes(1);
  });

  it.each([[undefined], ["supabase"], ["Torres"]])("VITE_AUTH_PROVIDER=%j → recusa carregar, sem carregar o aplicativo, criar runtime nem montar React", async (value) => {
    // Registro vazio: se a entrada importasse o aplicativo, ele seria carregado de novo.
    vi.resetModules();
    vi.stubEnv("VITE_AUTH_PROVIDER", value);
    await expect(import("@/main-torres")).rejects.toThrow(/só pode ser carregada com VITE_AUTH_PROVIDER=torres/);
    expect(mocks.appLoaded).not.toHaveBeenCalled();
    expect(mocks.createTorresAuthRuntime).not.toHaveBeenCalled();
    expect(mocks.createRoot).not.toHaveBeenCalled();
  });

  it("código-fonte: runtime criado no nível do módulo; sem dispose, efeitos ou desmontagem", () => {
    const code = readFileSync(ENTRY, "utf8");
    expect(code.match(/createTorresAuthRuntime\(/g)).toHaveLength(1);
    expect(code).toMatch(/^const runtime: TorresAuthRuntime = createTorresAuthRuntime\(\);$/m);
    expect(code).not.toMatch(/\.dispose\(|\bunmount\(|\buse(Effect|LayoutEffect|Memo|State|Ref)\b/);
    expect(code).not.toMatch(/\b(localStorage|sessionStorage|indexedDB|document\.cookie|caches\.)/);
  });
});

/**
 * Regra B1 revisada (P1.5.3.3): o modo Torres usa o roteador, os layouts, os
 * guards e os módulos do aplicativo, mas não pode ALCANÇAR o Supabase. O grafo
 * segue também os `import()` (páginas sob demanda): uma rota Torres que aponte
 * para uma página antiga reprova aqui, com o caminho até o Supabase.
 */
describe("main-torres.tsx: grafo de imports isolado do Supabase", () => {
  function runtimeClosure(start: string): { files: string[]; external: string[] } {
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
    visit(start);
    return { files: [...files].map((file) => path.relative(SRC, file).split(path.sep).join("/")), external: [...external] };
  }

  it("monta o aplicativo completo", () => {
    const { files } = runtimeClosure(ENTRY);
    for (const file of ["config/auth-mode.ts", "app/torres/torres-auth-runtime.ts", "routes/app-routes.tsx", "layouts/components/app-shell.tsx", "core/auth/pages/login-page.tsx"]) {
      expect(files).toContain(file);
    }
  });

  it("não alcança o Supabase nem a composição dele, por import estático ou dinâmico", () => {
    const { files, external } = runtimeClosure(ENTRY);
    expect(files.filter((file) => /supabase/i.test(file))).toEqual([]);
    expect(external.filter((spec) => /supabase/i.test(spec))).toEqual([]);
    const forbidden = /^(main\.tsx|app\/(app|bootstrap)\.tsx|providers\/|routes\/router\.tsx|infra\/(?!torres-api\/|storage\/paths\.ts)|core\/auth\/(auth-service|finalize-session|session-cleanup|principal-resolver)\.ts)/;
    expect(files.filter((file) => forbidden.test(file))).toEqual([]);
  });

  it("o verificador enxerga o Supabase onde ele existe (entrada Supabase)", () => {
    const { files, external } = runtimeClosure(path.join(SRC, "main.tsx"));
    expect(files).toContain("infra/supabase/client.ts");
    expect(external).toContain("@supabase/supabase-js");
  });
});

describe("cliente Supabase no modo Torres", () => {
  it("recusa ser inicializado", async () => {
    vi.resetModules();
    vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
    await expect(import("@/infra/supabase/client")).rejects.toThrow(/não pode ser inicializado no modo Torres/);
  });
});
