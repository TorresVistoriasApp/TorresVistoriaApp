import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * P1.5.2.5.3 (B1, M1 e A1) — regras estáticas sobre server/src:
 * - só o plugin de autenticação obtém direitos N4; ninguém mais os emite, converte ou reexporta;
 * - toda operação que recebe um direito o reconfere na transação;
 * - nenhuma instrução trava sessão e elevação juntas (a ordem ficaria fora do nosso controle);
 * - toda instrução que cria sessão SUCESSORA (copia `family_id`) trava a conta antes.
 * São verificações de texto: protegem contra uso indevido por engano, não contra código malicioso no processo.
 */
const ROOT = path.resolve(__dirname, "../..");
const SRC = path.join(ROOT, "server/src");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : full.endsWith(".ts") ? [full] : [];
  });
}

/** Sem comentários (o texto explicativo cita os nomes). */
const files = filesUnder(SRC).map((full) => ({
  name: path.relative(ROOT, full).split(path.sep).join("/"),
  code: readFileSync(full, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, ""),
}));
const matching = (pattern: RegExp) => files.filter((file) => pattern.test(file.code)).map((file) => file.name).sort();

const RECENT_MFA = "server/src/modules/auth/session/recent-mfa.ts";
const PLUGIN = "server/src/modules/auth/auth-plugin.ts";

describe("B1: emissão do direito N4", () => {
  it("authorizeRecentMfa só aparece no próprio módulo e no plugin de autenticação", () => {
    expect(matching(/\bauthorizeRecentMfa\b/)).toEqual([PLUGIN, RECENT_MFA].sort());
  });

  it("o plugin passa o ambiente da aplicação, nunca um literal", () => {
    const plugin = files.find((file) => file.name === PLUGIN)!.code;
    expect(plugin.match(/authorizeRecentMfa\(/g)).toHaveLength(1);
    expect(plugin).toMatch(/authorizeRecentMfa\(\{[^}]*environment: options\.environment\b/);
  });

  it("recent-mfa.ts só é importado por nome: sem import *, import() nem reexportação", () => {
    expect(matching(/(import\s*\*[^;]*|import\s*\(\s*|export\s*(\*|\{[^}]*\})\s*from\s*)["'][^"']*recent-mfa\.ts["']/)).toEqual([]);
  });

  it("um único ponto emite (WeakSet) e converte para RecentMfaGrant", () => {
    expect(matching(/issuedGrants\.add\(/)).toEqual([RECENT_MFA]);
    expect(matching(/\bas\s+(unknown\s+as\s+)?RecentMfaGrant\b/)).toEqual([RECENT_MFA]);
    const code = files.find((file) => file.name === RECENT_MFA)!.code;
    expect(code.match(/issuedGrants\.add\(/g)).toHaveLength(1);
    expect(code).not.toMatch(/export\s+(const|let)\s+issuedGrants/);
  });

  it("todo módulo que recebe o direito (fora do plugin) o reconfere com confirmRecentMfa(tx, ...)", () => {
    const receivers = files.filter((file) => /\bRecentMfaGrant\b/.test(file.code) && ![PLUGIN, RECENT_MFA].includes(file.name));
    expect(receivers.length).toBeGreaterThan(0);
    for (const file of receivers) expect(file.code, file.name).toMatch(/confirmRecentMfa\(tx,/);
  });
});

describe("ordem de travas (texto do SQL)", () => {
  it("M1: nenhuma cláusula de trava cita duas tabelas", () => {
    expect(matching(/FOR (?:SHARE|KEY SHARE|UPDATE|NO KEY UPDATE) OF \w+\s*,/)).toEqual([]);
  });

  it("A1: só rotação e troca de empresa criam sucessoras (INSERT com family_id), e ambas travam a conta", () => {
    const successors = matching(/INSERT INTO iam\.sessions[^;`]*\bfamily_id\b[^;`]*token_hash/);
    expect(successors).toEqual(["server/src/modules/auth/session/active-tenant-repository.ts", "server/src/modules/auth/session/session-repository.ts"]);
    for (const name of successors) expect(files.find((file) => file.name === name)!.code, name).toContain("FROM ${LOCKED_SESSION_ACCOUNT_SQL}");
  });
});
