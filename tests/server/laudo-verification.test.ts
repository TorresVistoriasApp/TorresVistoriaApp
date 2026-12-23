import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import type { Database } from "../../server/src/infra/database/postgres.ts";
import { DatabaseUnavailableError } from "../../server/src/infra/database/postgres.ts";
import { logPath } from "../../server/src/infra/logging/logger.ts";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";
import { VERIFY_LAUDO_CODE_SQL } from "../../server/src/modules/laudo-verification/laudo-verification-repository.ts";
import {
  createLaudoVerificationService,
  LAUDO_VERIFICATION_LIMITS,
  type LaudoVerificationLimits,
} from "../../server/src/modules/laudo-verification/laudo-verification-service.ts";
import {
  PUBLIC_LAUDO_VERIFICATION_LIMIT,
  PUBLIC_LAUDO_VERIFICATION_URL,
} from "../../server/src/modules/laudo-verification/laudo-verification.routes.ts";
import { buildVerificationCode, laudoObjectKey, VERIFICATION_CODE_PATTERN } from "../../server/src/modules/vistoria/laudos/laudo-requirements.ts";
import { createMemoryPhotoStorage, type MemoryPhotoStorage } from "../helpers/memory-photo-storage.ts";

/**
 * P1.7.4 — validação pública do laudo, sem banco real: padrão do código × CHECK da migration, serviço (formato,
 * inexistente, integridade, concorrência e prazo), rota pública (`buildApp` + `inject`, banco falso que só conhece a
 * consulta da função) e arquitetura do módulo. O comportamento no PostgreSQL real (função, dono, grants, RLS) está em
 * tests/server/laudo-verification.integration.test.ts.
 */

const ROOT = path.resolve(__dirname, "../..");
const MODULE_DIR = path.join(ROOT, "server/src/modules/laudo-verification");
const TENANT = "11111111-1111-4111-8111-111111111111";
const INSPECTION = "22222222-2222-4222-8222-222222222222";
const LAUDO = "33333333-3333-4333-8333-333333333333";
const KEY = laudoObjectKey(TENANT, INSPECTION, LAUDO);
const PDF = Buffer.from("%PDF-1.7\nconteúdo do laudo fictício\n%%EOF");
const CODE = "TV-K7M2-9XQH-4NWP";
const URL_OF = (code: string) => PUBLIC_LAUDO_VERIFICATION_URL.replace(":code", encodeURIComponent(code));
/** Valores que NUNCA podem sair na resposta pública. */
const PRIVATE = { objectKey: KEY, sha256: createHash("sha256").update(PDF).digest("hex"), tenant: TENANT, inspection: INSPECTION, laudo: LAUDO };

interface Row {
  laudo_number: string;
  issued_at: string;
  company_name: string | null;
  inspection_date: string | null;
  object_key: string;
  size_bytes: number;
  sha256: string;
}
const row = (overrides: Partial<Row> = {}): Row => ({
  laudo_number: "TV-2026-000148",
  issued_at: "2026-12-20T13:45:00.000Z",
  company_name: "Vistorias Alfa",
  inspection_date: "2026-12-19",
  object_key: KEY,
  size_bytes: PDF.length,
  sha256: PRIVATE.sha256,
  ...overrides,
});

/** Banco falso: só a consulta da função, por igualdade exata; registra cada chamada. */
function fakeDb(rows: Record<string, Row> = { [CODE]: row() }, options: { failing?: boolean } = {}) {
  const calls: Array<{ text: string; values: unknown[] }> = [];
  const db = {
    query: async (text: string, values: unknown[] = []) => {
      calls.push({ text, values });
      if (options.failing) throw new DatabaseUnavailableError("teste");
      if (text !== VERIFY_LAUDO_CODE_SQL) throw new Error(`consulta inesperada: ${text}`);
      const found = rows[values[0] as string];
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    },
    transaction: async () => {
      throw new Error("a validação pública não abre transação");
    },
    ping: async () => undefined,
    close: async () => undefined,
  } as unknown as Database;
  return { db, calls };
}

function storageWithPdf(body: Buffer = PDF): MemoryPhotoStorage {
  const storage = createMemoryPhotoStorage();
  storage.objects.set(KEY, { body: Buffer.from(body), contentType: "application/pdf" });
  return storage;
}

const silent = { warn: () => undefined, error: () => undefined };

describe("código de verificação: o mesmo formato do CHECK do banco", () => {
  it("o padrão da API é exatamente o do CHECK inspection_laudos_verification_code_check", async () => {
    const files = await listMigrationFiles();
    const file = files.find((name) => name.endsWith("_create-vistoria-inspection-laudos"))!;
    const sql = readFileSync(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8");
    const check = /CONSTRAINT inspection_laudos_verification_code_check CHECK \(verification_code ~ '([^']+)'\)/.exec(sql);
    expect(check?.[1]).toBe(VERIFICATION_CODE_PATTERN.source);
    expect(VERIFICATION_CODE_PATTERN.flags).toBe("");
  });

  it("todo código gerado na emissão passa no padrão; variações não passam", () => {
    for (let index = 0; index < 500; index += 1) expect(buildVerificationCode()).toMatch(VERIFICATION_CODE_PATTERN);
    for (const invalid of [
      "",
      "tv-k7m2-9xqh-4nwp",
      "TV-K7M2-9XQH-4NW",
      "TV-K7M2-9XQH-4NWPP",
      "TV-K7M0-9XQH-4NWP", // 0 fora do alfabeto
      "TV-K7MO-9XQH-4NWP", // O fora do alfabeto
      "TV-K7M1-9XQH-4NWP", // 1 fora do alfabeto
      "TV-K7MI-9XQH-4NWP", // I fora do alfabeto
      " TV-K7M2-9XQH-4NWP",
      "TV-K7M2-9XQH-4NWP\n",
      "TV_K7M2_9XQH_4NWP",
      "TV-2026-000148",
    ]) {
      expect(VERIFICATION_CODE_PATTERN.test(invalid), JSON.stringify(invalid)).toBe(false);
    }
  });
});

describe("serviço da validação pública", () => {
  it("formato inválido: { valid: false } sem consultar o banco nem o armazenamento", async () => {
    const { db, calls } = fakeDb();
    const storage = storageWithPdf();
    const service = createLaudoVerificationService({ db, storage, logger: silent });
    for (const code of ["", "abc", "tv-k7m2-9xqh-4nwp", "TV-K7M2-9XQH-4NWP ", "' OR 1=1 --", "x".repeat(500)]) {
      expect(await service.verify(code)).toEqual({ valid: false });
    }
    expect(calls).toEqual([]);
    expect(storage.calls).toEqual([]);
  });

  it("código no formato, sem laudo: a MESMA resposta do formato inválido; só a função é consultada, com o código como parâmetro", async () => {
    const { db, calls } = fakeDb();
    const storage = storageWithPdf();
    const service = createLaudoVerificationService({ db, storage, logger: silent });
    const missing = await service.verify("TV-AAAA-BBBB-CCCC");
    const invalid = await service.verify("inexistente");
    expect(missing).toEqual({ valid: false });
    expect(JSON.stringify(missing)).toBe(JSON.stringify(invalid));
    expect(calls).toEqual([{ text: VERIFY_LAUDO_CODE_SQL, values: ["TV-AAAA-BBBB-CCCC"] }]);
    expect(storage.calls).toEqual([]);
  });

  it("laudo encontrado e PDF igual ao registro: OK, só com os campos de identificação", async () => {
    const storage = storageWithPdf();
    const service = createLaudoVerificationService({ db: fakeDb().db, storage, logger: silent });
    const result = await service.verify(CODE);
    expect(result).toEqual({
      valid: true,
      laudoNumber: "TV-2026-000148",
      issuedAt: "2026-12-20T13:45:00.000Z",
      companyName: "Vistorias Alfa",
      inspectionDate: "2026-12-19",
      integrity: "OK",
    });
    expect(storage.calls).toEqual([{ op: "get", key: KEY }]);
    const text = JSON.stringify(result);
    for (const secret of Object.values(PRIVATE)) expect(text).not.toContain(secret);
  });

  it("FALHA: arquivo lido com SHA-256 diferente, com tamanho diferente, ou corrompido na leitura", async () => {
    const same = Buffer.from(PDF);
    same[10] = same[10]! ^ 0xff; // mesmo tamanho, outro conteúdo
    const cases: Array<[string, MemoryPhotoStorage]> = [
      ["sha256", storageWithPdf(same)],
      ["tamanho", storageWithPdf(Buffer.concat([PDF, Buffer.from(" ")]))],
    ];
    const corrupt = storageWithPdf();
    corrupt.failNext("get", "corrupt");
    cases.push(["corrompido", corrupt]);
    const errors: string[] = [];
    for (const [label, storage] of cases) {
      const service = createLaudoVerificationService({ db: fakeDb().db, storage, logger: { warn: () => undefined, error: (o) => void errors.push(JSON.stringify(o)) } });
      const result = await service.verify(CODE);
      expect(result, label).toMatchObject({ valid: true, integrity: "FALHA" });
    }
    expect(errors).toHaveLength(3);
    for (const entry of errors) {
      expect(entry).toContain("LAUDO_CHECK_MISMATCH");
      expect(entry).not.toContain(CODE);
      expect(entry).not.toContain(KEY);
    }
  });

  it("INDISPONIVEL: sem armazenamento, objeto ausente, armazenamento fora do ar ou recusando, chave fora do formato", async () => {
    const results: string[] = [];
    const logs: string[] = [];
    const logger = { warn: (o: object) => void logs.push(JSON.stringify(o)), error: (o: object) => void logs.push(JSON.stringify(o)) };
    const verifyWith = async (storage: MemoryPhotoStorage | null, rows?: Record<string, Row>) => {
      const result = await createLaudoVerificationService({ db: fakeDb(rows).db, storage, logger }).verify(CODE);
      expect(result.valid).toBe(true);
      results.push((result as { integrity: string }).integrity);
    };
    await verifyWith(null);
    await verifyWith(createMemoryPhotoStorage()); // objeto ausente
    for (const failure of ["unavailable", "rejected", "not_found"] as const) {
      const storage = storageWithPdf();
      storage.failNext("get", failure);
      await verifyWith(storage);
    }
    const untouched = storageWithPdf();
    await verifyWith(untouched, { [CODE]: row({ object_key: "../outra-empresa/arquivo.pdf" }) });
    expect(untouched.calls).toEqual([]);
    expect(results).toEqual(Array(6).fill("INDISPONIVEL"));
    for (const entry of logs) {
      expect(entry).not.toContain(CODE);
      expect(entry).not.toContain(KEY);
      expect(entry).not.toContain("outra-empresa");
    }
  });

  it("prazo: leitura que não termina vira INDISPONIVEL no prazo; a vaga só é devolvida quando a leitura acaba", async () => {
    const storage = storageWithPdf();
    const held = storage.holdNext("get");
    const limits: Partial<LaudoVerificationLimits> = { maxConcurrent: 1, maxQueued: 0, timeoutMs: 50 };
    const service = createLaudoVerificationService({ db: fakeDb().db, storage, logger: silent, limits });
    const started = Date.now();
    expect(await service.verify(CODE)).toMatchObject({ integrity: "INDISPONIVEL" });
    expect(Date.now() - started).toBeLessThan(2_000);
    await held.reached;
    // A leitura antiga ainda ocupa a única vaga: a próxima conferência não lê.
    expect(await service.verify(CODE)).toMatchObject({ integrity: "INDISPONIVEL" });
    expect(storage.calls).toHaveLength(1);
    held.release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await service.verify(CODE)).toMatchObject({ integrity: "OK" });
    expect(storage.calls).toHaveLength(2);
  });

  it("concorrência: no máximo maxConcurrent leituras; fila limitada; quem desiste da fila nunca lê", async () => {
    const storage = storageWithPdf();
    const first = storage.holdNext("get");
    const limits: Partial<LaudoVerificationLimits> = { maxConcurrent: 1, maxQueued: 1, timeoutMs: 200 };
    const service = createLaudoVerificationService({ db: fakeDb().db, storage, logger: silent, limits });
    const reading = service.verify(CODE);
    await first.reached;
    const queued = service.verify(CODE); // espera vaga
    await new Promise((resolve) => setTimeout(resolve, 5));
    // Fila cheia: na hora, sem ler.
    expect(await service.verify(CODE)).toMatchObject({ integrity: "INDISPONIVEL" });
    // A da fila desiste no prazo, antes de a vaga abrir.
    expect(await queued).toMatchObject({ integrity: "INDISPONIVEL" });
    first.release();
    expect(await reading).toMatchObject({ integrity: "INDISPONIVEL" }); // o prazo da primeira também venceu
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(storage.calls).toHaveLength(1);
    // Vaga liberada: a próxima lê normalmente.
    expect(await service.verify(CODE)).toMatchObject({ integrity: "OK" });
  });

  it("limites de produção: poucas leituras simultâneas e prazo menor que o da requisição", () => {
    expect(LAUDO_VERIFICATION_LIMITS).toEqual({ maxConcurrent: 2, maxQueued: 6, timeoutMs: 10_000 });
    expect(PUBLIC_LAUDO_VERIFICATION_LIMIT).toEqual({ max: 30, timeWindowMs: 60_000 });
  });
});

// ---------------------------------------------------------------------------
// Rota pública
// ---------------------------------------------------------------------------

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(options: { database?: Database | null; storage?: MemoryPhotoStorage | null; env?: Record<string, string> } = {}) {
  const logs: string[] = [];
  const config = loadConfig({
    NODE_ENV: "test",
    API_LOG_LEVEL: "info",
    AUTH_VISTORIA_ORIGINS: "http://localhost:3000",
    AUTH_CONSULTA_ORIGINS: "http://localhost:3001",
    ...options.env,
  });
  const app = await buildApp({
    config,
    database: options.database === undefined ? fakeDb().db : options.database,
    photoStorage: options.storage === undefined ? storageWithPdf() : options.storage,
    logDestination: { write: (chunk) => void logs.push(chunk) },
  });
  apps.push(app);
  await app.ready();
  return { app, logs };
}

describe("rota GET /api/v1/vistoria/public/laudos/:code", () => {
  it("é a política pública validada (sem sessão nem identidade), só GET e sem HEAD automático", async () => {
    const { app } = await setup();
    const routes = app.routeAuthInventory.filter((route) => route.url === PUBLIC_LAUDO_VERIFICATION_URL);
    expect(routes.map((route) => [route.method, route.access, route.allow, route.roles, route.recentMfa, route.expectedSessionRequired])).toEqual([
      ["GET", "public", null, null, false, false],
    ]);
    const head = await app.inject({ method: "HEAD", url: URL_OF(CODE) });
    expect(head.statusCode).toBe(404);
  });

  it("sem cookie: 200 com o laudo e integridade OK, sem cache, sem cookie emitido e sem dados internos", async () => {
    const { app } = await setup();
    const response = await app.inject({ method: "GET", url: URL_OF(CODE) });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.json()).toEqual({
      valid: true,
      laudoNumber: "TV-2026-000148",
      issuedAt: "2026-12-20T13:45:00.000Z",
      companyName: "Vistorias Alfa",
      inspectionDate: "2026-12-19",
      integrity: "OK",
    });
    for (const secret of Object.values(PRIVATE)) expect(response.body).not.toContain(secret);
    for (const word of ["client", "plate", "placa", "chassi", "responsible", "objectKey", "sha256", "digest", "tenant", "account"]) {
      expect(response.body.toLowerCase()).not.toContain(word.toLowerCase());
    }
  });

  it("código inválido e código inexistente: resposta idêntica (status, cabeçalhos relevantes e corpo)", async () => {
    const { app } = await setup();
    const invalids = ["abc", "tv-k7m2-9xqh-4nwp", "TV-K7M0-9XQH-4NWP", "' OR 1=1 --", "%00", "TV-K7M2-9XQH-4NWP%20", "x".repeat(90)];
    type Injected = Awaited<ReturnType<FastifyInstance["inject"]>>;
    const responses: Injected[] = [];
    for (const code of ["TV-AAAA-BBBB-CCCC", "TV-ZZZZ-2222-ZZZZ", ...invalids]) {
      // Já codificados ("%00", "%20") vão como estão; os demais, codificados aqui.
      const segment = code.startsWith("%") || code.endsWith("%20") ? code : encodeURIComponent(code);
      responses.push(await app.inject({ method: "GET", url: PUBLIC_LAUDO_VERIFICATION_URL.replace(":code", segment) }));
    }
    const shape = (response: Injected) =>
      JSON.stringify([response.statusCode, response.headers["content-type"], response.headers["cache-control"], response.body]);
    expect(new Set(responses.map(shape)).size).toBe(1);
    expect(responses[0]!.statusCode).toBe(200);
    expect(responses[0]!.json()).toEqual({ valid: false });
  });

  it("limite conhecido: parâmetro acima de 100 caracteres é 414 do roteador (maxParamLength), sem consultar o banco", async () => {
    const { db, calls } = fakeDb();
    const { app } = await setup({ database: db });
    const atLimit = await app.inject({ method: "GET", url: URL_OF("x".repeat(100)) });
    expect(atLimit.statusCode).toBe(200);
    expect(atLimit.json()).toEqual({ valid: false });
    const tooLong = await app.inject({ method: "GET", url: URL_OF("x".repeat(101)) });
    expect(tooLong.statusCode).toBe(414);
    expect(tooLong.body).not.toContain("valid");
    expect(calls).toEqual([]);
  });

  it("querystring de qualquer nome: 400, sem consultar o banco, também sem cache", async () => {
    const { db, calls } = fakeDb();
    const { app } = await setup({ database: db });
    for (const query of ["tenantId=1", "x=1", "code=TV-K7M2-9XQH-4NWP", "verbose"]) {
      const response = await app.inject({ method: "GET", url: `${URL_OF(CODE)}?${query}` });
      expect(response.statusCode, query).toBe(400);
      expect(response.headers["cache-control"], query).toBe("private, no-store");
    }
    expect(calls).toEqual([]);
  });

  it("limite por IP: depois de 30 consultas em 60 s, 429 com Retry-After e sem cache; outro IP segue livre", async () => {
    const { app } = await setup();
    for (let index = 0; index < PUBLIC_LAUDO_VERIFICATION_LIMIT.max; index += 1) {
      const ok = await app.inject({ method: "GET", url: URL_OF(index % 2 ? CODE : "TV-AAAA-BBBB-CCCC"), remoteAddress: "198.51.100.7" });
      expect(ok.statusCode).toBe(200);
    }
    const limited = await app.inject({ method: "GET", url: URL_OF(CODE), remoteAddress: "198.51.100.7" });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe("RATE_LIMITED");
    expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
    expect(limited.headers["cache-control"]).toBe("private, no-store");
    expect(limited.body).not.toContain("TV-2026");
    const other = await app.inject({ method: "GET", url: URL_OF(CODE), remoteAddress: "203.0.113.9" });
    expect(other.statusCode).toBe(200);
  });

  it("limite geral da aplicação (antes da rota) também responde sem cache", async () => {
    const { app } = await setup({ env: { API_RATE_LIMIT_MAX: "2" } });
    await app.inject({ method: "GET", url: URL_OF(CODE), remoteAddress: "198.51.100.8" });
    await app.inject({ method: "GET", url: URL_OF(CODE), remoteAddress: "198.51.100.8" });
    const limited = await app.inject({ method: "GET", url: URL_OF(CODE), remoteAddress: "198.51.100.8" });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["cache-control"]).toBe("private, no-store");
  });

  it("sem banco configurado ou banco fora do ar: 503 genérico, sem cache, sem distinguir códigos", async () => {
    for (const database of [null, fakeDb({}, { failing: true }).db]) {
      const { app } = await setup({ database });
      const valid = await app.inject({ method: "GET", url: URL_OF(CODE) });
      expect(valid.statusCode).toBe(503);
      expect(valid.headers["cache-control"]).toBe("private, no-store");
      expect(valid.body).not.toContain(CODE);
    }
  });

  it("sem armazenamento configurado: o laudo é identificado e a integridade sai INDISPONIVEL", async () => {
    const { app } = await setup({ storage: null });
    const response = await app.inject({ method: "GET", url: URL_OF(CODE) });
    expect(response.json()).toMatchObject({ valid: true, integrity: "INDISPONIVEL" });
  });

  it("logs: o código nunca aparece (caminho mascarado), nem chave do objeto ou hash", async () => {
    const storage = storageWithPdf(Buffer.from("adulterado"));
    const { app, logs } = await setup({ storage });
    await app.inject({ method: "GET", url: URL_OF(CODE) });
    await app.inject({ method: "GET", url: URL_OF("TV-AAAA-BBBB-CCCC") });
    await app.inject({ method: "GET", url: `${URL_OF(CODE)}?x=1` });
    const text = logs.join("\n");
    expect(text).toContain("/api/v1/vistoria/public/laudos/[REDACTED]");
    expect(text).toContain("LAUDO_CHECK_MISMATCH");
    for (const secret of [CODE, "TV-AAAA-BBBB-CCCC", KEY, PRIVATE.sha256]) expect(text).not.toContain(secret);
  });
});

describe("logPath", () => {
  it("mascara tudo depois do prefixo da validação pública, sem caixa; demais caminhos só perdem a query", () => {
    expect(logPath("/api/v1/vistoria/public/laudos/TV-K7M2-9XQH-4NWP?x=1")).toBe("/api/v1/vistoria/public/laudos/[REDACTED]");
    expect(logPath("/API/V1/VISTORIA/PUBLIC/LAUDOS/TV-K7M2-9XQH-4NWP/extra")).toBe("/API/V1/VISTORIA/PUBLIC/LAUDOS/[REDACTED]");
    expect(logPath("/api/v1/vistoria/inspections/abc?token=1")).toBe("/api/v1/vistoria/inspections/abc");
    expect(logPath("/api/v1/vistoria/public/laudos")).toBe("/api/v1/vistoria/public/laudos");
  });
});

describe("arquitetura do módulo laudo-verification", () => {
  const files = readdirSync(MODULE_DIR).map((name) => path.join(MODULE_DIR, name));
  const code = (file: string) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  const rel = (file: string) => path.relative(ROOT, file).split(path.sep).join("/");

  it("três arquivos: repositório, serviço e rotas", () => {
    expect(files.map(rel).sort()).toEqual([
      "server/src/modules/laudo-verification/laudo-verification-repository.ts",
      "server/src/modules/laudo-verification/laudo-verification-service.ts",
      "server/src/modules/laudo-verification/laudo-verification.routes.ts",
    ]);
  });

  it("SQL: só a função do banco, uma instrução constante; nenhuma tabela lida diretamente", () => {
    const sqlLiterals = files.flatMap((file) =>
      [...code(file).matchAll(/`[^`]*`|"(?:[^"\\]|\\.)*"/g)].map((match) => match[0]).filter((text) => /\b(SELECT|FROM|JOIN|INSERT|UPDATE|DELETE)\b/.test(text)),
    );
    expect(sqlLiterals).toEqual([`"${VERIFY_LAUDO_CODE_SQL}"`]);
    expect(VERIFY_LAUDO_CODE_SQL).toMatch(/^SELECT [\w:, ]+ FROM vistoria\.verify_laudo_code\(\$1\)$/);
    for (const file of files) {
      const text = code(file);
      expect(text, rel(file)).not.toMatch(/\.transaction\(|withTenantTransaction|SET_TENANT_CONTEXT|set_config/);
      expect(text, rel(file)).not.toMatch(/supabase/i);
    }
  });

  it("rota: política pública declarada, sem sessão, sem empresa e sem ler corpo, query ou cabeçalhos", () => {
    const text = code(path.join(MODULE_DIR, "laudo-verification.routes.ts"));
    expect(text).toMatch(/public:\s*\{\s*reason:/);
    expect(text).not.toMatch(/requirePrincipal|requireSession|tenantScopeOf|requireSession\(|request\.(body|query|headers|cookies)/);
  });

  it("serviço: formato conferido antes de qualquer consulta; nunca registra o código, a chave ou o hash", () => {
    const text = code(path.join(MODULE_DIR, "laudo-verification-service.ts"));
    const formatCheck = text.indexOf("VERIFICATION_CODE_PATTERN.test(code)");
    expect(formatCheck).toBeGreaterThan(-1);
    expect(formatCheck).toBeLessThan(text.indexOf("findLaudoByVerificationCode(db, code)"));
    const logCalls = [...text.matchAll(/logger\.(warn|error)\(\{([^}]*)\}/g)].map((match) => match[2]!);
    expect(logCalls.length).toBeGreaterThan(0);
    for (const fields of logCalls) expect(fields).not.toMatch(/\b(code:\s*code|objectKey|sha256|verificationCode)\b/);
  });

  it("código de verificação gerado aleatoriamente não colide em amostra (sanidade do alfabeto de 32 símbolos)", () => {
    const seen = new Set(Array.from({ length: 2_000 }, () => buildVerificationCode((size) => randomBytes(size))));
    expect(seen.size).toBe(2_000);
  });
});
