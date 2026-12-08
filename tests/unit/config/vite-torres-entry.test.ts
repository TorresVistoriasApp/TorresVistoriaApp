import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * P1.4.3.4c.2 — seleção da entrada HTML pelo plugin `torres:auth-entry`
 * (vite.config.ts), pelo pipeline REAL do Vite.
 *
 * Tudo roda em PROCESSO FILHO com diretório de trabalho TEMPORÁRIO (o `envDir`
 * padrão é `process.cwd()`): nenhum `.env` real do repositório é lido. Os
 * arquivos `.env.*` usados aqui são criados pelo próprio teste. O servidor é
 * criado em `middlewareMode`, sem HMR, sem watcher e sem descoberta de
 * dependências (cache em diretório temporário): nada escuta porta e nada é
 * escrito no repositório.
 */

const ROOT = path.resolve(__dirname, "../../..");
const CONFIG = path.join(ROOT, "vite.config.ts");
const VITE_URL = pathToFileURL(path.join(ROOT, "node_modules/vite/dist/node/index.js")).href;
const INDEX_HTML = readFileSync(path.join(ROOT, "index.html"), "utf8");
const PLUGIN = "torres:auth-entry";
const SUPABASE_SRC = 'src="/src/main.tsx"';
const TORRES_SRC = 'src="/src/main-torres.tsx"';
const REFUSAL = /VITE_AUTH_PROVIDER=torres não é permitido em build de produção/;
/** Cada caso sobe um processo Node com o Vite (lento sob a carga da suíte completa). */
const CHILD_PROCESS_TEST_TIMEOUT_MS = 60_000;
const MULTI_CHILD_PROCESS_TEST_TIMEOUT_MS = 180_000;

const temps: string[] = [];
function tempDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "torres-vite-entry-"));
  temps.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content, "utf8");
  return dir;
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" };
  delete env.VITE_AUTH_PROVIDER;
  delete env.TORRES_STAGING_DEV;
  return { ...env, ...extra };
}

function runChild<T>(script: string, cwd: string, env: Record<string, string>): T {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd,
    env: childEnv(env),
    encoding: "utf8",
    timeout: 120_000,
  });
  const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "";
  try {
    return JSON.parse(line) as T;
  } catch {
    throw new Error(`Saída inesperada do processo filho (status ${result.status}): ${result.stderr.slice(0, 2000)}`);
  }
}

type HtmlResult = { ok: true; html: string } | { ok: false; message: string };
interface ServeOutput {
  ok: boolean;
  message?: string;
  hasPlugin?: boolean;
  results?: HtmlResult[];
}

/** Servidor de desenvolvimento real (`createServer`) + `server.transformIndexHtml` (todos os hooks, na ordem do Vite). */
function serveTransform(options: { env?: Record<string, string>; files?: Record<string, string>; htmls?: string[] }): ServeOutput {
  const cwd = tempDir(options.files);
  const htmls = options.htmls ?? [INDEX_HTML];
  const script = `
    const { createServer } = await import(${JSON.stringify(VITE_URL)});
    const out = { ok: true };
    let server;
    try {
      server = await createServer({
        configFile: ${JSON.stringify(CONFIG)},
        root: ${JSON.stringify(ROOT)},
        mode: "development",
        logLevel: "silent",
        cacheDir: ${JSON.stringify(path.join(cwd, ".vite-cache"))},
        appType: "custom",
        server: { middlewareMode: true, hmr: false, watch: null },
        optimizeDeps: { noDiscovery: true, include: [] },
      });
      out.hasPlugin = server.config.plugins.some((plugin) => plugin.name === ${JSON.stringify(PLUGIN)});
      out.results = [];
      for (const html of ${JSON.stringify(htmls)}) {
        try {
          out.results.push({ ok: true, html: await server.transformIndexHtml("/", html) });
        } catch (error) {
          out.results.push({ ok: false, message: String(error?.message ?? error) });
        }
      }
    } catch (error) {
      out.ok = false;
      out.message = String(error?.message ?? error);
    } finally {
      await server?.close();
    }
    console.log(JSON.stringify(out));
  `;
  return runChild<ServeOutput>(script, cwd, options.env ?? {});
}

/** `resolveConfig` (sem compilar nada): presença do plugin e proteção do build. */
function resolvePlugins(options: { command: "build" | "serve"; mode: string; preview?: boolean; env?: Record<string, string> }) {
  const script = `
    const { resolveConfig } = await import(${JSON.stringify(VITE_URL)});
    try {
      const config = await resolveConfig(
        { configFile: ${JSON.stringify(CONFIG)}, logLevel: "silent" },
        ${JSON.stringify(options.command)},
        ${JSON.stringify(options.mode)},
        undefined,
        ${JSON.stringify(options.preview ?? false)},
      );
      console.log(JSON.stringify({ ok: true, hasPlugin: config.plugins.some((plugin) => plugin.name === ${JSON.stringify(PLUGIN)}) }));
    } catch (error) {
      console.log(JSON.stringify({ ok: false, message: String(error?.message ?? error) }));
    }
  `;
  return runChild<{ ok: boolean; hasPlugin?: boolean; message?: string }>(script, tempDir(), options.env ?? {});
}

function htmlOf(output: ServeOutput, index = 0): string {
  expect(output.ok, output.message).toBe(true);
  const result = output.results![index]!;
  if (!result.ok) throw new Error(result.message);
  return result.html;
}

const count = (text: string, needle: string) => text.split(needle).length - 1;

describe("serve: seleção da entrada no index.html real", () => {
  it("VITE_AUTH_PROVIDER=torres (variável do processo) → só a entrada principal vira /src/main-torres.tsx", () => {
    const output = serveTransform({ env: { VITE_AUTH_PROVIDER: "torres" } });
    expect(output.hasPlugin).toBe(true);
    const html = htmlOf(output);
    expect(count(html, TORRES_SRC)).toBe(1);
    expect(html).not.toContain("/src/main.tsx");
    // O restante do HTML original continua lá (o Vite só acrescenta seus próprios scripts).
    for (const line of INDEX_HTML.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.includes("/src/main.tsx"))) {
      expect(html).toContain(line);
    }
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it("sem a variável → mantém /src/main.tsx (comportamento atual)", () => {
    const html = htmlOf(serveTransform({}));
    expect(count(html, SUPABASE_SRC)).toBe(1);
    expect(html).not.toContain("main-torres");
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it("supabase → mantém /src/main.tsx", () => {
    const html = htmlOf(serveTransform({ env: { VITE_AUTH_PROVIDER: "supabase" } }));
    expect(count(html, SUPABASE_SRC)).toBe(1);
    expect(html).not.toContain("main-torres");
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it.each([["Torres"], [" torres"], ["torres "], ["1"]])("valor inválido %j → mantém /src/main.tsx", (value) => {
    const html = htmlOf(serveTransform({ env: { VITE_AUTH_PROVIDER: value } }));
    expect(count(html, SUPABASE_SRC)).toBe(1);
    expect(html).not.toContain("main-torres");
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it("valor efetivo: arquivo .env do envDir seleciona Torres; a variável do processo tem precedência", () => {
    const files = { ".env.development": "VITE_AUTH_PROVIDER=torres\n" };
    expect(htmlOf(serveTransform({ files }))).toContain(TORRES_SRC);
    const overridden = htmlOf(serveTransform({ files, env: { VITE_AUTH_PROVIDER: "supabase" } }));
    expect(overridden).toContain(SUPABASE_SRC);
    expect(overridden).not.toContain("main-torres");
  }, MULTI_CHILD_PROCESS_TEST_TIMEOUT_MS);
});

describe("serve: só a tag de entrada é transformada", () => {
  const UNRELATED = [
    '<script type="module" src="/src/outra-entrada.ts"></script>',
    '<script>window.__referencia = "/src/main.tsx";</script>',
    '<script src="/scripts/classico.js"></script>',
  ];
  const withEntry = (entry: string) =>
    `<!doctype html><html><head>${UNRELATED.join("")}</head><body><div id="root"></div>${entry}</body></html>`;
  const ENTRY = '<script type="module" src="/src/main.tsx"></script>';

  it("torres: scripts e referências não relacionados ficam intactos; HTML sem a entrada (ou com duas) falha", () => {
    const output = serveTransform({
      env: { VITE_AUTH_PROVIDER: "torres" },
      htmls: [withEntry(ENTRY), withEntry(""), withEntry(ENTRY + ENTRY)],
    });
    const html = htmlOf(output, 0);
    for (const tag of UNRELATED) expect(html).toContain(tag);
    expect(count(html, TORRES_SRC)).toBe(1);
    expect(html).not.toContain(SUPABASE_SRC);
    // Falha fechada: nunca cai silenciosamente na entrada Supabase no modo Torres.
    for (const index of [1, 2]) {
      const result = output.results![index]!;
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toMatch(/Modo Torres: esperado exatamente um <script type="module" src="\/src\/main\.tsx">/);
    }
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it("supabase: o mesmo HTML (com ou sem entrada) passa sem nenhuma troca", () => {
    const output = serveTransform({ htmls: [withEntry(ENTRY), withEntry("")] });
    const html = htmlOf(output, 0);
    for (const tag of UNRELATED) expect(html).toContain(tag);
    expect(count(html, SUPABASE_SRC)).toBe(1);
    expect(html).not.toContain("main-torres");
    expect(output.results![1]!.ok).toBe(true);
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);
});

describe("build e preview: o plugin não participa; a proteção de build continua", () => {
  it("build (production, staging, development) sem torres → configuração resolvida e plugin ausente", () => {
    for (const mode of ["production", "staging", "development"]) {
      const result = resolvePlugins({ command: "build", mode });
      expect(result.ok, `${mode}: ${result.message}`).toBe(true);
      expect(result.hasPlugin, mode).toBe(false);
    }
  }, MULTI_CHILD_PROCESS_TEST_TIMEOUT_MS);

  it("build de produção com VITE_AUTH_PROVIDER=torres → recusado pela proteção existente", () => {
    const result = resolvePlugins({ command: "build", mode: "production", env: { VITE_AUTH_PROVIDER: "torres" } });
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(REFUSAL);
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it("preview com torres → plugin ausente (serve o build pronto, que nunca tem a entrada Torres)", () => {
    const result = resolvePlugins({ command: "serve", mode: "production", preview: true, env: { VITE_AUTH_PROVIDER: "torres" } });
    expect(result.ok, result.message).toBe(true);
    expect(result.hasPlugin).toBe(false);
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);
});
