import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { assertTorresProductionBuild, scanTorresBundle, torresProductionBuildRequested } from "../../../scripts/lib/torres-build.mjs";
import { resolveAuthProvider } from "@/config/auth-mode";

/** Build de produção do modo Torres (Bloco 4A): opção explícita, sem afrouxar o build padrão. */
const ROOT = path.resolve(__dirname, "../../..");
const temps: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(tmpdir(), "torres-build-"));
  temps.push(dir);
  return dir;
};
afterAll(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

describe("pedido do build Torres", () => {
  it("só o valor 1 liga; outro valor é erro, nunca desligado em silêncio", () => {
    expect(torresProductionBuildRequested({})).toBe(false);
    expect(torresProductionBuildRequested({ TORRES_PRODUCTION_BUILD: "1" })).toBe(true);
    for (const value of ["true", "0", " 1"]) expect(() => torresProductionBuildRequested({ TORRES_PRODUCTION_BUILD: value })).toThrow(/só aceita o valor 1/);
  });

  it("exige modo production, VITE_AUTH_PROVIDER=torres e nenhuma outra VITE_*", () => {
    const ok = { VITE_AUTH_PROVIDER: "torres" };
    expect(() => assertTorresProductionBuild({ mode: "production", viteEnv: ok })).not.toThrow();
    expect(() => assertTorresProductionBuild({ mode: "staging", viteEnv: ok })).toThrow(/production/);
    expect(() => assertTorresProductionBuild({ mode: "production", viteEnv: {} })).toThrow(/VITE_AUTH_PROVIDER=torres/);
    expect(() => assertTorresProductionBuild({ mode: "production", viteEnv: { VITE_AUTH_PROVIDER: "supabase" } })).toThrow(/VITE_AUTH_PROVIDER=torres/);
    const refused = () => assertTorresProductionBuild({ mode: "production", viteEnv: { ...ok, VITE_SUPABASE_URL: "https://valor-secreto.test" } });
    expect(refused).toThrow(/VITE_SUPABASE_URL/);
    expect(refused).not.toThrow(/valor-secreto/);
  });

  it("resolveAuthProvider: torres em produção só com o build Torres", () => {
    expect(resolveAuthProvider("torres", { prod: true, torresBuild: true })).toBe("torres");
    expect(() => resolveAuthProvider("torres", { prod: true, torresBuild: false })).toThrow(/não é permitido/);
    expect(resolveAuthProvider("supabase", { prod: true, torresBuild: true })).toBe("supabase");
  });
});

describe("vite.config.ts com a opção explícita", () => {
  const resolve = (env: Record<string, string>) => {
    const vite = pathToFileURL(path.join(ROOT, "node_modules/vite/dist/node/index.js")).href;
    const script = `const { resolveConfig } = await import(${JSON.stringify(vite)});
      try { const c = await resolveConfig({ configFile: ${JSON.stringify(path.join(ROOT, "vite.config.ts"))}, logLevel: "silent" }, "build", "production");
        console.log(JSON.stringify({ ok: true, envDir: c.envDir, flag: c.define.__TORRES_PRODUCTION_BUILD__, plugins: c.plugins.map((p) => p.name) })); }
      catch (error) { console.log(JSON.stringify({ ok: false, message: String(error.message) })); }`;
    const base = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("VITE_") && !name.startsWith("TORRES_")));
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: tempDir(), env: { ...base, ...env }, encoding: "utf8" });
    return JSON.parse(child.stdout.trim().split("\n").at(-1)!) as { ok: boolean; envDir?: string; flag?: string; plugins?: string[]; message?: string };
  };

  it("entrada Torres ativa, sem ler nenhum .env do projeto; o build padrão não muda", () => {
    const torres = resolve({ TORRES_PRODUCTION_BUILD: "1", VITE_AUTH_PROVIDER: "torres" });
    expect(torres).toMatchObject({ ok: true, flag: "true" });
    expect(torres.envDir).toMatch(/vite-torres-envdir$/);
    expect(torres.plugins).toContain("torres:auth-entry");
    const standard = resolve({});
    expect(standard).toMatchObject({ ok: true, flag: "false" });
    expect(standard.plugins).not.toContain("torres:auth-entry");
  }, 60_000);

  it("recusa a opção sem o provedor, e variável do Supabase junto", () => {
    expect(resolve({ TORRES_PRODUCTION_BUILD: "1" }).message).toMatch(/exige VITE_AUTH_PROVIDER=torres/);
    expect(resolve({ TORRES_PRODUCTION_BUILD: "1", VITE_AUTH_PROVIDER: "torres", VITE_SUPABASE_ANON_KEY: "x" }).message).toMatch(/VITE_SUPABASE_ANON_KEY/);
  }, 60_000);
});

describe("varredura do bundle", () => {
  const bundle = (content: string, name = "assets/app.js") => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "assets"));
    writeFileSync(path.join(dir, "index.html"), "<div id=root></div>");
    writeFileSync(path.join(dir, name), content);
    return scanTorresBundle(dir);
  };

  it("aprova conteúdo comum, inclusive a palavra Supabase num texto", () => {
    expect(bundle("const t = 'autenticação via Supabase'; const mask = /service_role|token/;")).toEqual([]);
  });

  it.each([
    ["endereço", "fetch('https://abc.supabase.co')"],
    ["SDK", "class GoTrueClient {}"],
    ["chave", `const k='sb_${"publishable"}_abcdefgh1234'`],
    ["JWT", `const k='eyJ${"hbGciOiJIUzI1"}.eyJ${"yb2xlIjoiYW5vbiJ9"}.x'`],
    ["segredo do servidor", "process.env.DATABASE_URL"],
    ["chave privada", `-----BEGIN ${"PRIVATE KEY"}-----`],
    ["URL de banco", `postgres://u:${"p"}@host/db`],
  ])("recusa %s, sem repetir o conteúdo", (_name, content) => {
    const problems = bundle(content);
    expect(problems).toHaveLength(1);
    expect(problems[0]).not.toContain(content);
  });

  it("recusa mapa de código e build sem index.html", () => {
    expect(bundle("{}", "assets/app.js.map")).toEqual(["app.js.map: mapa de código-fonte"]);
    expect(scanTorresBundle(path.join(tempDir(), "vazio"))).toEqual(["index.html ausente"]);
  });
});
