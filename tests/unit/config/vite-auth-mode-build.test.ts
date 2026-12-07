import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

/**
 * P1.4.3.4a — integração da proteção do modo de autenticação com o build REAL do
 * Vite (vite.config.ts → loadEnv → resolveAuthProvider).
 *
 * Tudo roda em PROCESSO FILHO com diretório de trabalho TEMPORÁRIO: o `envDir`
 * padrão da configuração é `process.cwd()`, então nenhum `.env` real do
 * repositório é lido. Os arquivos `.env.*` usados aqui são criados pelo próprio
 * teste, com valores fictícios. O cenário de staging usa o `envDir` de staging do
 * repositório (só tem `.gitkeep`).
 */

const ROOT = path.resolve(__dirname, "../../..");
const CONFIG = path.join(ROOT, "vite.config.ts");
const VITE_BIN = path.join(ROOT, "node_modules/vite/bin/vite.js");
const VITE_URL = pathToFileURL(path.join(ROOT, "node_modules/vite/dist/node/index.js")).href;
const STAGING_ENV_DIR = path.join(ROOT, "scripts/vite-staging-envdir");
const REFUSAL = /VITE_AUTH_PROVIDER=torres não é permitido em build de produção/;
/**
 * Cada `resolveInChild` sobe um processo Node e carrega o Vite (1–2 s; mais sob
 * a carga da suíte completa). O padrão de 5 s do Vitest não basta: os casos que
 * usam processo filho recebem este timeout explícito (só eles; nada global).
 */
const CHILD_PROCESS_TEST_TIMEOUT_MS = 60_000;

const temps: string[] = [];
function tempDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(path.join(tmpdir(), "torres-vite-auth-"));
  temps.push(dir);
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content, "utf8");
  return dir;
}
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

/** Ambiente do filho: o do processo SEM as variáveis controladas pelo teste, mais as indicadas. */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" };
  delete env.VITE_AUTH_PROVIDER;
  delete env.TORRES_STAGING_DEV;
  return { ...env, ...extra };
}

/**
 * `resolveConfig` do Vite num processo filho: carrega vite.config.ts exatamente
 * como `vite build`/`vite` fariam (comando e modo informados), sem compilar nada.
 */
function resolveInChild(options: { command: "build" | "serve"; mode: string; cwd: string; env?: Record<string, string> }) {
  const script = `
    const { resolveConfig } = await import(${JSON.stringify(VITE_URL)});
    try {
      const config = await resolveConfig(
        { configFile: ${JSON.stringify(CONFIG)}, logLevel: "silent" },
        ${JSON.stringify(options.command)},
        ${JSON.stringify(options.mode)},
      );
      console.log(JSON.stringify({ ok: true, envDir: config.envDir }));
    } catch (error) {
      console.log(JSON.stringify({ ok: false, name: error?.name, message: String(error?.message ?? error) }));
    }
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: options.cwd,
    env: childEnv(options.env ?? {}),
    encoding: "utf8",
    timeout: 120_000,
  });
  const line = result.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1) ?? "";
  return { parsed: JSON.parse(line) as { ok: boolean; envDir?: string; name?: string; message?: string }, stdout: result.stdout, stderr: result.stderr };
}

/** `vite build` DIRETO (CLI), com saída num diretório temporário. */
function viteBuildCli(cwd: string, env: Record<string, string>) {
  const outDir = path.join(cwd, "dist-teste");
  const result = spawnSync(process.execPath, [VITE_BIN, "build", "--config", CONFIG, "--outDir", outDir, "--logLevel", "error"], {
    cwd,
    env: childEnv(env),
    encoding: "utf8",
    timeout: 120_000,
  });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}`, outDir };
}

describe("vite.config.ts: proteção do modo de autenticação no build", () => {
  it("build com VITE_AUTH_PROVIDER=torres (variável do processo) → configuração recusada", () => {
    const { parsed } = resolveInChild({ command: "build", mode: "production", cwd: tempDir(), env: { VITE_AUTH_PROVIDER: "torres" } });
    expect(parsed.ok).toBe(false);
    expect(parsed.name).toBe("AuthModeConfigError");
    expect(parsed.message).toMatch(REFUSAL);
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it("build sem a variável e com supabase → configuração resolvida (comportamento atual)", () => {
    expect(resolveInChild({ command: "build", mode: "production", cwd: tempDir() }).parsed.ok).toBe(true);
    expect(resolveInChild({ command: "build", mode: "production", cwd: tempDir(), env: { VITE_AUTH_PROVIDER: "supabase" } }).parsed.ok).toBe(true);
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it.each([["Torres"], [" torres"], ["torres "], ["1"]])("valor inválido %j não ativa Torres e não bloqueia o build", (value) => {
    expect(resolveInChild({ command: "build", mode: "production", cwd: tempDir(), env: { VITE_AUTH_PROVIDER: value } }).parsed.ok).toBe(true);
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it("qualquer --mode de build também é recusado (ex.: staging e development)", () => {
    for (const mode of ["staging", "development"]) {
      const { parsed } = resolveInChild({ command: "build", mode, cwd: tempDir(), env: { VITE_AUTH_PROVIDER: "torres" } });
      expect(parsed.ok, mode).toBe(false);
      expect(parsed.message, mode).toMatch(REFUSAL);
    }
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it("servidor de desenvolvimento (serve) com torres NÃO é bloqueado (o modo isolado vive só no dev)", () => {
    expect(resolveInChild({ command: "serve", mode: "development", cwd: tempDir(), env: { VITE_AUTH_PROVIDER: "torres" } }).parsed.ok).toBe(true);
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it("valor vindo de arquivo .env do envDir é aplicado; a variável do processo tem precedência", () => {
    const withTorresFile = () => tempDir({ ".env.production": "VITE_AUTH_PROVIDER=torres\n" });
    const fromFile = resolveInChild({ command: "build", mode: "production", cwd: withTorresFile() });
    expect(fromFile.parsed.ok).toBe(false);
    expect(fromFile.parsed.message).toMatch(REFUSAL);
    // O processo diz supabase: vence o arquivo, como no próprio Vite.
    expect(resolveInChild({ command: "build", mode: "production", cwd: withTorresFile(), env: { VITE_AUTH_PROVIDER: "supabase" } }).parsed.ok).toBe(true);
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it("envDir preservado: padrão = diretório de trabalho; TORRES_STAGING_DEV=1 = scripts/vite-staging-envdir", () => {
    const cwd = tempDir();
    expect(path.resolve(resolveInChild({ command: "build", mode: "production", cwd }).parsed.envDir!)).toBe(path.resolve(cwd));
    const staging = resolveInChild({ command: "serve", mode: "development", cwd: tempDir(), env: { TORRES_STAGING_DEV: "1" } });
    expect(path.resolve(staging.parsed.envDir!)).toBe(path.resolve(STAGING_ENV_DIR));
    // A proteção usa o MESMO envDir: arquivo torres num cwd temporário não afeta o envDir de staging.
    const stagingBuild = resolveInChild({
      command: "build",
      mode: "production",
      cwd: tempDir({ ".env.production": "VITE_AUTH_PROVIDER=torres\n" }),
      env: { TORRES_STAGING_DEV: "1" },
    });
    expect(stagingBuild.parsed.ok).toBe(true);
  }, CHILD_PROCESS_TEST_TIMEOUT_MS);

  it("vite build DIRETO pela CLI com torres: falha antes de gerar saída; mensagem clara e sem segredos", () => {
    const cwd = tempDir({ ".env.production": "VITE_SEGREDO_FICTICIO=valor-que-nao-pode-vazar-123\n" });
    const run = viteBuildCli(cwd, { VITE_AUTH_PROVIDER: "torres" });
    expect(run.status).not.toBe(0);
    expect(run.output).toMatch(REFUSAL);
    expect(existsSync(run.outDir)).toBe(false);
    expect(run.output).not.toContain("valor-que-nao-pode-vazar-123");
    expect(run.output).not.toContain("VITE_SEGREDO_FICTICIO");
  }, 120_000);
});
