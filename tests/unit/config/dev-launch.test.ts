import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { errorMessageIsSafe, PROD_DEV_CONFIRM_ENV } from "../../../scripts/lib/backend-target-guard.mjs";
import { resolveDevLaunch } from "../../../scripts/lib/local-dev-env.mjs";

/**
 * Guarda do `npm run dev`: exceção à proteção de produção só para o provedor
 * exatamente `torres`. Tudo em diretório temporário, com referências fictícias:
 * nenhum `.env` real é lido e o Vite real não é iniciado.
 */

const REPO = path.resolve(__dirname, "../../..");
const PROD_REF = "aaaaaaaaaaaaaaaaaaaa";
const STAGING_REF = "bbbbbbbbbbbbbbbbbbbb";
const urlOf = (ref: string) => `https://${ref}.supabase.co`;

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "torres-dev-launch-"));
  mkdirSync(path.join(root, "supabase"));
  writeFileSync(path.join(root, "supabase/config.toml"), `project_id = "${PROD_REF}"\n`);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const envLocal = (...lines: string[]) => writeFileSync(path.join(root, ".env.local"), lines.join("\n"));
const PROD_URL = `VITE_API_URL=${urlOf(PROD_REF)}`;

describe("resolveDevLaunch", () => {
  it("Torres inicia com a URL Supabase de produção, declarado no shell ou no .env.local", () => {
    envLocal(PROD_URL);
    expect(resolveDevLaunch(root, { VITE_AUTH_PROVIDER: "torres", OUTRA: "x" })).toEqual({
      ok: true,
      torres: true,
      env: { VITE_AUTH_PROVIDER: "torres", OUTRA: "x" },
    });
    envLocal(PROD_URL, "VITE_AUTH_PROVIDER=torres");
    // Fixado no ambiente do Vite, mesmo vindo só do arquivo.
    expect(resolveDevLaunch(root, {})).toEqual({ ok: true, torres: true, env: { VITE_AUTH_PROVIDER: "torres" } });
  });

  it.each([undefined, "", "supabase", "Torres", "TORRES", " torres", "torres ", '"torres"', "torres,supabase", "true", "1"])(
    "provedor %j no shell: Supabase de produção continua bloqueado",
    (provider) => {
      envLocal(PROD_URL);
      const launch = resolveDevLaunch(root, provider === undefined ? {} : { VITE_AUTH_PROVIDER: provider });
      expect(launch).toMatchObject({ ok: false, code: "production_dev_blocked" });
      expect(errorMessageIsSafe(launch.message!)).toBe(true);
      expect(launch).not.toHaveProperty("env");
    },
  );

  it.each(["supabase", "Torres", '"torres"', "torres # comentário", "torres;", ""])("provedor %j no .env.local: bloqueado", (provider) => {
    envLocal(PROD_URL, `VITE_AUTH_PROVIDER=${provider}`);
    expect(resolveDevLaunch(root, {})).toMatchObject({ ok: false, code: "production_dev_blocked" });
  });

  it("shell decide sobre o arquivo: supabase (ou vazio) no shell anula torres no .env.local", () => {
    envLocal(PROD_URL, "VITE_AUTH_PROVIDER=torres");
    for (const provider of ["supabase", ""]) {
      expect(resolveDevLaunch(root, { VITE_AUTH_PROVIDER: provider }).ok, provider).toBe(false);
    }
  });

  it("a URL não define o modo: sem provedor, destino não produtivo segue no Supabase, sem provedor fixado", () => {
    envLocal(`VITE_API_URL=${urlOf(STAGING_REF)}`);
    const shell = { OUTRA: "x" };
    expect(resolveDevLaunch(root, shell)).toEqual({ ok: true, torres: false, env: shell });
  });

  it("a liberação explícita do fluxo Supabase não muda", () => {
    envLocal(PROD_URL);
    expect(resolveDevLaunch(root, { [PROD_DEV_CONFIRM_ENV]: "1" })).toMatchObject({ ok: true, torres: false });
  });

  it("as outras verificações valem também no modo Torres: shell contraditório e URL inválida", () => {
    envLocal(`VITE_API_URL=${urlOf(STAGING_REF)}`);
    expect(resolveDevLaunch(root, { VITE_AUTH_PROVIDER: "torres", VITE_API_URL: urlOf(PROD_REF) })).toMatchObject({
      ok: false,
      code: "shell_env_contradicts_staging",
    });
    envLocal("VITE_API_URL=nao-e-url");
    expect(resolveDevLaunch(root, { VITE_AUTH_PROVIDER: "torres" }).ok).toBe(false);
  });

  it.each(["build", "preview", "optimize"])("a exceção não vale para `vite %s`", (command) => {
    envLocal(PROD_URL);
    expect(resolveDevLaunch(root, { VITE_AUTH_PROVIDER: "torres" }, [command])).toMatchObject({ ok: false, code: "production_dev_blocked" });
  });
});

describe("scripts/run-dev-guard.mjs (processo real, Vite substituído)", () => {
  /** Roda uma cópia do script num repositório temporário, com um `npx` falso que grava o que recebeu. */
  function runGuard(shell: Record<string, string>) {
    mkdirSync(path.join(root, "scripts"));
    mkdirSync(path.join(root, "bin"));
    cpSync(path.join(REPO, "scripts/run-dev-guard.mjs"), path.join(root, "scripts/run-dev-guard.mjs"));
    cpSync(path.join(REPO, "scripts/lib"), path.join(root, "scripts/lib"), { recursive: true });
    const output = path.join(root, "vite.json");
    writeFileSync(
      path.join(root, "bin/dump.mjs"),
      `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(output)}, JSON.stringify({ provider: process.env.VITE_AUTH_PROVIDER ?? null, args: process.argv.slice(2) }));`,
    );
    writeFileSync(path.join(root, "bin/npx.cmd"), `@"${process.execPath}" "%~dp0dump.mjs" %*\r\n`);
    writeFileSync(path.join(root, "bin/npx"), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/dump.mjs" "$@"\n`);
    chmodSync(path.join(root, "bin/npx"), 0o755);

    const env: NodeJS.ProcessEnv = { ...process.env, ...shell };
    for (const key of ["VITE_API_URL", "VITE_SUPABASE_URL", PROD_DEV_CONFIRM_ENV]) delete env[key];
    if (!("VITE_AUTH_PROVIDER" in shell)) delete env.VITE_AUTH_PROVIDER;
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH")!;
    env[pathKey] = `${path.join(root, "bin")}${path.delimiter}${env[pathKey]}`;
    const result = spawnSync(process.execPath, [path.join(root, "scripts/run-dev-guard.mjs")], { env, encoding: "utf8" });
    return { status: result.status, text: `${result.stdout}${result.stderr}`, vite: existsSync(output) ? JSON.parse(readFileSync(output, "utf8")) : null };
  }

  it("Torres: o processo do Vite recebe VITE_AUTH_PROVIDER=torres, mesmo vindo do arquivo; nada da URL é impresso", () => {
    envLocal(PROD_URL, "VITE_AUTH_PROVIDER=torres");
    const run = runGuard({});
    expect(run).toMatchObject({ status: 0, vite: { provider: "torres", args: ["vite"] } });
    expect(run.text).not.toContain(PROD_REF);
  });

  it.each([{}, { VITE_AUTH_PROVIDER: "supabase" }, { VITE_AUTH_PROVIDER: "Torres" }])("%j com URL de produção: sai com erro e o Vite não inicia", (shell) => {
    envLocal(PROD_URL);
    const run = runGuard(shell as Record<string, string>);
    expect(run).toMatchObject({ status: 1, vite: null });
    expect(run.text).not.toContain(PROD_REF);
  });
});
