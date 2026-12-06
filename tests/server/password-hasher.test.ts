import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { loadConfig, type PasswordHashingConfig } from "../../server/src/config/env.ts";
import { deriveArgon2id, type Argon2idDerive } from "../../server/src/modules/auth/password/argon2id.ts";
import { PasswordHashOverloadedError } from "../../server/src/modules/auth/password/operation-limiter.ts";
import {
  createPasswordHasher,
  identifyPasswordAlgorithm,
  InvalidPasswordInputError,
  MAX_PASSWORD_BYTES,
  type LegacyPasswordVerifier,
  type PasswordHasherOptions,
} from "../../server/src/modules/auth/password/password-hasher.ts";

/** P1.3.2B — serviço de senhas. Somente dados sintéticos. */

const PASSWORD = `Senha-Sintetica-${randomBytes(6).toString("hex")}`;
const SYNTHETIC_BCRYPT = `$2a$10$${"b".repeat(53)}`;
const baseConfig = (): PasswordHashingConfig => loadConfig({ NODE_ENV: "test" }).passwordHashing;

function captureLogger() {
  const lines: Array<{ object: Record<string, unknown>; message: string }> = [];
  return { lines, warn: (object: Record<string, unknown>, message: string) => lines.push({ object, message }) };
}

const build = (overrides: Partial<PasswordHasherOptions> = {}) =>
  createPasswordHasher({ config: baseConfig(), ...overrides });

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe("hash e verificação Argon2id", () => {
  it("padrões da configuração: m=19456, t=2, p=1, concorrência 2, fila 32", () => {
    expect(baseConfig()).toEqual({
      argon2id: { memoryKib: 19456, passes: 2, parallelism: 1 },
      maxConcurrency: 2,
      maxQueued: 32,
    });
  });

  it("senha correta aceita; incorreta rejeitada", async () => {
    const hasher = build();
    const hash = await hasher.hash(PASSWORD);
    expect(hash.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
    await expect(hasher.verify(PASSWORD, { hash, algorithm: "argon2id" })).resolves.toEqual({
      ok: true,
      needsRehash: false,
      algorithm: "argon2id",
    });
    await expect(hasher.verify(`${PASSWORD}!`, { hash, algorithm: "argon2id" })).resolves.toEqual({
      ok: false,
      needsRehash: false,
      reason: "mismatch",
    });
  });

  it("política mais forte → needsRehash após verificação bem-sucedida", async () => {
    const hash = await build().hash(PASSWORD);
    const stronger = build({ config: { ...baseConfig(), argon2id: { memoryKib: 47_104, passes: 2, parallelism: 1 } } });
    expect(stronger.needsRehash({ hash, algorithm: "argon2id" })).toBe(true);
    await expect(stronger.verify(PASSWORD, { hash, algorithm: "argon2id" })).resolves.toMatchObject({
      ok: true,
      needsRehash: true,
    });
    expect(build().needsRehash({ hash, algorithm: "argon2id" })).toBe(false);
  });

  it("paralelismo da política acima do armazenado → needsRehash (serviço)", async () => {
    const hash = await build().hash(PASSWORD); // p=1
    const parallel2 = build({ config: { ...baseConfig(), argon2id: { memoryKib: 19_456, passes: 2, parallelism: 2 } } });
    expect(parallel2.needsRehash({ hash, algorithm: "argon2id" })).toBe(true);
    await expect(parallel2.verify(PASSWORD, { hash, algorithm: "argon2id" })).resolves.toEqual({
      ok: true,
      needsRehash: true,
      algorithm: "argon2id",
    });
    // Hash gerado com p=2 sob a política padrão (p=1): superior, sem rehash.
    const hashP2 = await parallel2.hash(PASSWORD);
    expect(build().needsRehash({ hash: hashP2, algorithm: "argon2id" })).toBe(false);
  });

  it("recusa política fora dos limites na criação", () => {
    for (const argon2id of [
      { memoryKib: 1024, passes: 2, parallelism: 1 },
      { memoryKib: 19456, passes: 1, parallelism: 1 },
      { memoryKib: 19456, passes: 2, parallelism: 0 },
    ]) {
      expect(() => build({ config: { ...baseConfig(), argon2id } })).toThrow(RangeError);
    }
  });
});

describe("entrada da senha", () => {
  it("limite medido em bytes UTF-8, não em caracteres", async () => {
    const hasher = build();
    const euro1024 = `${"€".repeat(341)}a`; // 341 × 3 + 1 = 1024 bytes
    const euro1026 = "€".repeat(342); // 342 caracteres, 1026 bytes
    expect(Buffer.byteLength(euro1024)).toBe(MAX_PASSWORD_BYTES);
    expect(euro1026.length).toBeLessThan(MAX_PASSWORD_BYTES);

    const hash = await hasher.hash(euro1024);
    expect((await hasher.verify(euro1024, { hash, algorithm: "argon2id" })).ok).toBe(true);

    await expect(hasher.hash(euro1026)).rejects.toBeInstanceOf(InvalidPasswordInputError);
    await expect(hasher.verify(euro1026, { hash, algorithm: "argon2id" })).resolves.toMatchObject({
      ok: false,
      reason: "invalid_password",
    });
    await expect(hasher.hash("a".repeat(MAX_PASSWORD_BYTES + 1))).rejects.toBeInstanceOf(InvalidPasswordInputError);
  });

  it("senha vazia, não string ou com UTF-16 inválido é recusada sem derivar", async () => {
    const derive = vi.fn<Argon2idDerive>(deriveArgon2id);
    const hasher = build({ argon2: { derive } });
    const hash = `$argon2id$v=19$m=19456,t=2,p=1$${"A".repeat(22)}$${"A".repeat(43)}`;
    for (const input of ["", "abc\uD800", "\uDC00xyz", undefined, null, 123]) {
      await expect(hasher.hash(input as string)).rejects.toBeInstanceOf(InvalidPasswordInputError);
      await expect(hasher.verify(input as string, { hash, algorithm: "argon2id" })).resolves.toMatchObject({
        ok: false,
        reason: "invalid_password",
      });
    }
    expect(derive).not.toHaveBeenCalled();
    // Par substituto válido (emoji) é aceito.
    expect(identifyPasswordAlgorithm(await hasher.hash("senha-😀-ok"))).toBe("argon2id");
  });

  it("acentos preservados sem normalização (NFC ≠ NFD)", async () => {
    const hasher = build();
    const nfc = "Ação-Sênha-Çedilha".normalize("NFC");
    const nfd = nfc.normalize("NFD");
    expect(nfc).not.toBe(nfd);

    const hashNfc = await hasher.hash(nfc);
    expect((await hasher.verify(nfc, { hash: hashNfc, algorithm: "argon2id" })).ok).toBe(true);
    expect(await hasher.verify(nfd, { hash: hashNfc, algorithm: "argon2id" })).toMatchObject({
      ok: false,
      reason: "mismatch",
    });

    const hashNfd = await hasher.hash(nfd);
    expect((await hasher.verify(nfd, { hash: hashNfd, algorithm: "argon2id" })).ok).toBe(true);
    expect((await hasher.verify(nfc, { hash: hashNfd, algorithm: "argon2id" })).ok).toBe(false);
  });

  it("espaços nas pontas e caixa não são alterados", async () => {
    const hasher = build();
    const hash = await hasher.hash(" Senha ");
    expect((await hasher.verify(" Senha ", { hash, algorithm: "argon2id" })).ok).toBe(true);
    expect((await hasher.verify("Senha", { hash, algorithm: "argon2id" })).ok).toBe(false);
    expect((await hasher.verify(" senha ", { hash, algorithm: "argon2id" })).ok).toBe(false);
  });
});

describe("algoritmo armazenado", () => {
  it("identifica pelo formato", () => {
    expect(identifyPasswordAlgorithm("$argon2id$v=19$m=1,t=1,p=1$a$b")).toBe("argon2id");
    for (const prefix of ["$2a$", "$2b$", "$2y$", "$2x$"]) {
      expect(identifyPasswordAlgorithm(`${prefix}10$abc`)).toBe("bcrypt");
    }
    for (const value of ["$argon2i$v=19$", "$2$10$abc", "plain", "", null, 1]) {
      expect(identifyPasswordAlgorithm(value)).toBe("unknown");
    }
  });

  it("bcrypt sem verificador aprovado → reset_required, sem tentar autenticar", async () => {
    const derive = vi.fn<Argon2idDerive>(deriveArgon2id);
    const hasher = build({ argon2: { derive } });
    await expect(hasher.verify(PASSWORD, { hash: SYNTHETIC_BCRYPT, algorithm: "bcrypt" })).resolves.toEqual({
      ok: false,
      needsRehash: false,
      reason: "reset_required",
    });
    expect(derive).not.toHaveBeenCalled();
    expect(hasher.needsRehash({ hash: SYNTHETIC_BCRYPT, algorithm: "bcrypt" })).toBe(true);
  });

  it("coluna e formato divergentes → malformed_hash (bcrypt nunca é lido como Argon2id)", async () => {
    const derive = vi.fn<Argon2idDerive>(deriveArgon2id);
    const hasher = build({ argon2: { derive } });
    const argonHash = await build().hash(PASSWORD);
    await expect(hasher.verify(PASSWORD, { hash: SYNTHETIC_BCRYPT, algorithm: "argon2id" })).resolves.toMatchObject({
      ok: false,
      reason: "malformed_hash",
    });
    await expect(hasher.verify(PASSWORD, { hash: argonHash, algorithm: "bcrypt" })).resolves.toMatchObject({
      ok: false,
      reason: "malformed_hash",
    });
    expect(derive).not.toHaveBeenCalled();
  });

  it("algoritmo desconhecido e conta sem senha falham com segurança", async () => {
    const hasher = build();
    await expect(hasher.verify(PASSWORD, { hash: "$scrypt$abc", algorithm: "scrypt" })).resolves.toMatchObject({
      ok: false,
      reason: "unsupported_algorithm",
    });
    await expect(hasher.verify(PASSWORD, { hash: null, algorithm: null })).resolves.toMatchObject({
      ok: false,
      reason: "no_password",
    });
    await expect(hasher.verify(PASSWORD, { hash: "$argon2id$x", algorithm: "argon2id" })).resolves.toMatchObject({
      ok: false,
      reason: "malformed_hash",
    });
  });

  it("verificador legado plugável: confere → ok com rehash; não confere → mismatch", async () => {
    const verify = vi.fn(async (password: Buffer) => password.toString("utf8") === PASSWORD);
    const bcrypt: LegacyPasswordVerifier = { algorithm: "bcrypt", verify };
    const hasher = build({ legacyVerifiers: [bcrypt] });
    await expect(hasher.verify(PASSWORD, { hash: SYNTHETIC_BCRYPT, algorithm: "bcrypt" })).resolves.toEqual({
      ok: true,
      needsRehash: true,
      algorithm: "bcrypt",
    });
    await expect(hasher.verify("outra", { hash: SYNTHETIC_BCRYPT, algorithm: "bcrypt" })).resolves.toMatchObject({
      ok: false,
      reason: "mismatch",
    });
    expect(verify).toHaveBeenCalledTimes(2);
    expect(() => build({ legacyVerifiers: [bcrypt, bcrypt] })).toThrow(/duplicado/);
  });
});

describe("falha segura e logs", () => {
  it("exceção criptográfica → ok:false (error), sem lançar, semáforo liberado e log sem segredos", async () => {
    const realHash = await build().hash(PASSWORD);
    const logger = captureLogger();
    const failing = Object.assign(new Error(`falha contendo ${PASSWORD} e ${realHash}`), { code: "ERR_CRYPTO_FAKE" });
    const hasher = build({ logger, argon2: { derive: async () => Promise.reject(failing) } });

    await expect(hasher.verify(PASSWORD, { hash: realHash, algorithm: "argon2id" })).resolves.toEqual({
      ok: false,
      needsRehash: false,
      reason: "error",
    });
    expect(hasher.stats()).toEqual({ active: 0, queued: 0 });
    expect(logger.lines).toHaveLength(1);
    expect(logger.lines[0]!.object).toEqual({ algorithm: "argon2id", errorName: "Error", errorCode: "ERR_CRYPTO_FAKE" });

    const serialized = JSON.stringify(logger.lines);
    const parts = realHash.split("$");
    for (const secret of [PASSWORD, realHash, parts[4]!, parts[5]!]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("exceção síncrona da derivação também é contida", async () => {
    const realHash = await build().hash(PASSWORD);
    const hasher = build({
      argon2: {
        derive: () => {
          throw new TypeError("sync");
        },
      },
    });
    await expect(hasher.verify(PASSWORD, { hash: realHash, algorithm: "argon2id" })).resolves.toMatchObject({
      ok: false,
      reason: "error",
    });
    await expect(hasher.hash(PASSWORD)).rejects.toBeInstanceOf(TypeError);
    expect(hasher.stats()).toEqual({ active: 0, queued: 0 });
  });

  it("verificador legado que lança → error, log só com metadados", async () => {
    const logger = captureLogger();
    const hasher = build({
      logger,
      legacyVerifiers: [{ algorithm: "bcrypt", verify: async () => Promise.reject(new Error(SYNTHETIC_BCRYPT)) }],
    });
    await expect(hasher.verify(PASSWORD, { hash: SYNTHETIC_BCRYPT, algorithm: "bcrypt" })).resolves.toMatchObject({
      ok: false,
      reason: "error",
    });
    const serialized = JSON.stringify(logger.lines);
    expect(serialized).not.toContain(SYNTHETIC_BCRYPT);
    expect(serialized).not.toContain(PASSWORD);
  });

  it("fluxo normal não registra nada", async () => {
    const logger = captureLogger();
    const hasher = build({ logger });
    const hash = await hasher.hash(PASSWORD);
    await hasher.verify(PASSWORD, { hash, algorithm: "argon2id" });
    await hasher.verify("errada", { hash, algorithm: "argon2id" });
    expect(logger.lines).toEqual([]);
  });
});

describe("concorrência", () => {
  it("respeita o máximo de operações simultâneas", async () => {
    let running = 0;
    let peak = 0;
    const derive: Argon2idDerive = async (...args) => {
      running += 1;
      peak = Math.max(peak, running);
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        return await deriveArgon2id(...args);
      } finally {
        running -= 1;
      }
    };
    const hasher = build({ config: { ...baseConfig(), maxConcurrency: 2, maxQueued: 20 }, argon2: { derive } });
    const hash = await build().hash(PASSWORD);
    const results = await Promise.all(
      Array.from({ length: 8 }, () => hasher.verify(PASSWORD, { hash, algorithm: "argon2id" })),
    );
    expect(results.every((result) => result.ok)).toBe(true);
    expect(peak).toBe(2);
    expect(hasher.stats()).toEqual({ active: 0, queued: 0 });
  });

  it("fila cheia → overloaded (verify) e PasswordHashOverloadedError (hash)", async () => {
    const gate = deferred();
    const derive: Argon2idDerive = async (...args) => {
      await gate.promise;
      return deriveArgon2id(...args);
    };
    const hasher = build({ config: { ...baseConfig(), maxConcurrency: 1, maxQueued: 1 }, argon2: { derive } });
    const hash = await build().hash(PASSWORD);
    const stored = { hash, algorithm: "argon2id" };

    const first = hasher.verify(PASSWORD, stored); // executando
    const second = hasher.verify(PASSWORD, stored); // na fila
    await vi.waitFor(() => expect(hasher.stats()).toEqual({ active: 1, queued: 1 }));

    await expect(hasher.verify(PASSWORD, stored)).resolves.toEqual({ ok: false, needsRehash: false, reason: "overloaded" });
    await expect(hasher.hash(PASSWORD)).rejects.toBeInstanceOf(PasswordHashOverloadedError);

    gate.resolve();
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
    expect(hasher.stats()).toEqual({ active: 0, queued: 0 });
    // Após a rajada, volta a aceitar.
    expect((await hasher.verify(PASSWORD, stored)).ok).toBe(true);
  });

  it("não bloqueia o event loop durante hash e verificação reais", async () => {
    const hasher = build();
    let spins = 0;
    let spinning = true;
    const spin = () => {
      if (!spinning) return;
      spins += 1;
      setImmediate(spin);
    };
    setImmediate(spin);
    const hash = await hasher.hash(PASSWORD);
    await hasher.verify(PASSWORD, { hash, algorithm: "argon2id" });
    spinning = false;
    // Com argon2Sync seriam ~0 voltas; assíncrono dá milhares em ~40 ms.
    expect(spins).toBeGreaterThan(20);
  });
});
