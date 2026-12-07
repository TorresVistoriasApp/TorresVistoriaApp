import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTorresAuthApi } from "@/infra/torres-api/auth-api";
import { createTorresApiClient } from "@/infra/torres-api/http-client";
import { createTorresAuthController, type TorresAuthPort } from "@/core/auth/torres";

/**
 * P1.4.3.4b — isolamento do núcleo da autenticação Torres:
 * 1. o cliente REAL da Torres API satisfaz a porta do controlador (se o
 *    contrato mudar, o typecheck dos testes acusa aqui);
 * 2. o código de `src/core/auth/torres/` não chega, em tempo de execução, a
 *    React, Supabase ou `src/infra` (risco R1: o cliente Supabase é criado na
 *    importação e ligaria uma segunda autoridade de sessão).
 */

const SRC = path.resolve(__dirname, "../../../../../src");
const TORRES_CORE = path.join(SRC, "core/auth/torres");

/** Fecho de imports executáveis (ignora `import type` e `export type`). */
function runtimeClosure(entries: string[]): { files: string[]; external: string[] } {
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
      const spec = match[2]!;
      const resolved = resolve(file, spec);
      if (resolved) visit(resolved);
      else external.add(spec);
    }
    // import() dinâmico e import de efeito colateral também contam.
    for (const match of code.matchAll(/import\(\s*"([^"]+)"\s*\)|(?:^|\n)\s*import\s+"([^"]+)"/g)) {
      const spec = (match[1] ?? match[2])!;
      const resolved = resolve(file, spec);
      if (resolved) visit(resolved);
      else external.add(spec);
    }
  };
  entries.forEach(visit);
  return { files: [...files].map((file) => path.relative(SRC, file).split(path.sep).join("/")), external: [...external] };
}

const coreEntries = readdirSync(TORRES_CORE)
  .filter((name) => /\.tsx?$/.test(name))
  .map((name) => path.join(TORRES_CORE, name));

describe("isolamento do núcleo Torres", () => {
  it("o cliente real da Torres API satisfaz TorresAuthPort e alimenta o controlador", () => {
    const port: TorresAuthPort = createTorresAuthApi(createTorresApiClient({ baseUrl: "", fetch: async () => new Response(null) }));
    const controller = createTorresAuthController({ api: port });
    expect(controller.getState()).toEqual({ status: "initializing" });
    controller.dispose();
  });

  it("não chega a React, Supabase nem src/infra em tempo de execução", () => {
    const { files, external } = runtimeClosure(coreEntries);
    expect(coreEntries.length).toBeGreaterThanOrEqual(3);
    expect(files.filter((file) => file.startsWith("infra/"))).toEqual([]);
    expect(files.filter((file) => /supabase/i.test(file))).toEqual([]);
    expect(external.filter((spec) => /^react($|\/)|^react-dom|supabase/i.test(spec))).toEqual([]);
    // Só núcleo puro: o próprio módulo, RBAC e catálogo de planos (sem dependências externas).
    expect(external).toEqual([]);
    expect(files.every((file) => file.startsWith("core/"))).toBe(true);
  });

  it("não usa armazenamento do navegador nem APIs de janela", () => {
    for (const file of coreEntries) {
      const code = readFileSync(file, "utf8");
      expect(code, file).not.toMatch(/\b(localStorage|sessionStorage|indexedDB|document\.cookie|window\.)/);
    }
  });
});
