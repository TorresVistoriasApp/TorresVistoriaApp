import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertSerialHomologation,
  HOMOLOG_API_POOL_MAX,
  HOMOLOG_API_ROLE_CONNECTION_LIMIT,
  HomologationConcurrencyError,
} from "./support/homologation-api.ts";

/**
 * P1.7.4d — conexões do papel da API (`torres_homolog_api`, CONNECTION LIMIT 5) nas homologações, pelo TEXTO das
 * suítes (sem banco). Na P1.7.4c, o pool padrão (10) de uma suíte do Chrome passou de 5 conexões e o PostgreSQL recusou
 * as excedentes (53300 → 503). Regras cobradas de TODA suíte que usa `TORRES_TEST_API_DATABASE_URL`, atual ou futura:
 * - execução serial: `assertSerialHomologation()` é a primeira instrução do `beforeAll` que cria o banco;
 * - pool explícito: exatamente um `DATABASE_POOL_MAX: HOMOLOG_API_POOL_MAX`, na configuração da API;
 * - orçamento: pool + clientes diretos com o papel da API ≤ limite do papel;
 * - nada de testes concorrentes dentro da suíte.
 */

const ROOT = path.resolve(__dirname, "../..");
const TESTS = path.join(ROOT, "tests");
const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? filesUnder(full) : full.endsWith(".ts") ? [full] : [];
  });
}

/**
 * Sem comentários de linha inteira nem blocos que começam a linha (o texto explicativo cita os nomes procurados).
 * Não remove `//` no meio da linha: URLs em strings (`http://...`) ficam intactas.
 */
const code = (file: string) =>
  readFileSync(file, "utf8")
    .replace(/^\s*\/\*[\s\S]*?\*\/[ \t]*$/gm, "")
    .replace(/^\s*\/\/.*$/gm, "");

const SELF = path.join(TESTS, "server/homologation-api-architecture.test.ts");
const suites = filesUnder(TESTS).filter((file) => file !== SELF && !/[\\/](support|helpers)[\\/]/.test(file) && code(file).includes("TORRES_TEST_API_DATABASE_URL"));

/** Conexões diretas com o papel da API (fora do pool da aplicação). */
const directApiClients = (text: string) => [...text.matchAll(/new pg\.(Client|Pool)\(\s*testClientConfig\(\s*(api|apiTarget\(\))\b/g)].length;

describe("constantes do papel da API", () => {
  it("limite do papel = 5 (rolconnlimit conferido); pool entre 1 e 4, sobrando ao menos uma conexão", () => {
    expect(HOMOLOG_API_ROLE_CONNECTION_LIMIT).toBe(5);
    const pool = Number(HOMOLOG_API_POOL_MAX);
    expect(Number.isInteger(pool)).toBe(true);
    expect(pool).toBeGreaterThanOrEqual(1);
    expect(pool).toBeLessThanOrEqual(4);
    expect(pool).toBeLessThan(HOMOLOG_API_ROLE_CONNECTION_LIMIT);
  });
});

describe("guarda de execução serial", () => {
  it("aceita só maxWorkers = 1; paralelo, ausente ou fora do tipo é recusado", () => {
    expect(() => assertSerialHomologation({ maxWorkers: 1 })).not.toThrow();
    // `undefined` não entra: é o valor padrão do parâmetro (a configuração real do worker, testada abaixo).
    for (const config of [{ maxWorkers: 2 }, { maxWorkers: 8 }, { maxWorkers: "1" }, { maxWorkers: 0 }, {}, null]) {
      expect(() => assertSerialHomologation(config), JSON.stringify(config)).toThrow(HomologationConcurrencyError);
    }
  });

  it("lê a configuração REAL do worker do vitest: recusa exatamente quando esta execução não é serial", () => {
    const worker = (globalThis as { __vitest_worker__?: { config?: { maxWorkers?: unknown } } }).__vitest_worker__?.config;
    expect(worker, "configuração do worker indisponível: a guarda não teria como decidir").toBeDefined();
    if (worker!.maxWorkers === 1) expect(() => assertSerialHomologation()).not.toThrow();
    else expect(() => assertSerialHomologation()).toThrow(HomologationConcurrencyError);
  });
});

describe("suítes que usam o papel da API (TORRES_TEST_API_DATABASE_URL)", () => {
  it("são encontradas (o teste não passa vazio) e incluem as conhecidas", () => {
    const names = suites.map(rel);
    for (const known of [
      "tests/integration/torres-dashboard-homologation.integration.test.ts",
      "tests/integration/torres-inspection-edit-homologation.integration.test.ts",
      "tests/server/checklist-homologation.integration.test.ts",
      "tests/server/dashboard-homologation.integration.test.ts",
      "tests/server/inspection-list-homologation.integration.test.ts",
      "tests/server/inspection-type-writes-homologation.integration.test.ts",
      "tests/server/laudo-verification-homologation.integration.test.ts",
      "tests/server/photos-homologation.integration.test.ts",
      "tests/server/torres-inspections-homologation.integration.test.ts",
      "tests/server/torres-mfa-homologation.integration.test.ts",
    ]) {
      expect(names).toContain(known);
    }
  });

  it.each(suites.map((file) => [rel(file), file]))("%s: guarda serial como primeira instrução do beforeAll, antes de qualquer banco", (_name, file) => {
    const text = code(file);
    expect(text).toMatch(/import \{[^}]*\bassertSerialHomologation\b[^}]*\} from "[./]+(server\/)?support\/homologation-api\.ts";/);
    const create = text.indexOf("createTemporaryDatabase(");
    expect(create).toBeGreaterThan(-1);
    const hook = text.lastIndexOf("beforeAll(async () => {", create);
    expect(hook).toBeGreaterThan(-1);
    // Primeira instrução do gancho: nada (conexão, banco, catálogo) antes da guarda.
    expect(text.slice(hook + "beforeAll(async () => {".length).trimStart().startsWith("assertSerialHomologation();")).toBe(true);
    expect(text.match(/assertSerialHomologation\(\)/g)).toHaveLength(1);
  });

  it.each(suites.map((file) => [rel(file), file]))("%s: um pool explícito da API, no limite comum, e orçamento de conexões ≤ limite do papel", (_name, file) => {
    const text = code(file);
    // Uma aplicação (um pool) com o papel da API, com o limite explícito NA MESMA configuração.
    const apiUrls = [...text.matchAll(/DATABASE_URL: testDatabaseUrl\((api|apiTarget\(\)), [^)]*\),/g)];
    expect(apiUrls).toHaveLength(1);
    const configStart = text.lastIndexOf("loadConfig({", apiUrls[0]!.index);
    const configEnd = text.indexOf("})", apiUrls[0]!.index);
    expect(text.slice(configStart, configEnd)).toMatch(/\bDATABASE_POOL_MAX: HOMOLOG_API_POOL_MAX,/);
    // Nenhum outro valor de pool no arquivo (nem literal acima de 4, nem sobrescrita).
    expect(text.match(/DATABASE_POOL_MAX/g)).toHaveLength(1);
    expect(Number(HOMOLOG_API_POOL_MAX) + directApiClients(text)).toBeLessThanOrEqual(HOMOLOG_API_ROLE_CONNECTION_LIMIT);
  });

  it.each(suites.map((file) => [rel(file), file]))("%s: sem testes concorrentes nem pools extras com o papel da API", (_name, file) => {
    const text = code(file);
    expect(text).not.toMatch(/\.concurrent\b|concurrent:\s*true/);
    expect(text).not.toMatch(/createPostgresDatabase\(|new pg\.Pool\(/);
  });
});

describe("configuração do vitest do repositório", () => {
  it("não força paralelismo de arquivos nem testes concorrentes (a execução serial vem do runner, conferida pela guarda)", () => {
    for (const name of ["vitest.config.ts", "server/vitest.config.ts"]) {
      let text: string;
      try {
        text = readFileSync(path.join(ROOT, name), "utf8");
      } catch {
        continue;
      }
      expect(text, name).not.toMatch(/fileParallelism:\s*true|concurrent:\s*true|maxWorkers:\s*(?!1\b)\d+/);
    }
  });
});
