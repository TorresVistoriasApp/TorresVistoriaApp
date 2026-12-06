import type * as NodeCrypto from "node:crypto";
import { randomBytes as realRandomBytes, timingSafeEqual } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ARGON2ID_DEFAULT_PARAMS,
  ARGON2ID_LIMITS,
  argon2idNeedsRehash,
  deriveArgon2id,
  encodeArgon2idPhc,
  hashArgon2id,
  isNativeArgon2Available,
  nativeArgon2id,
  parseArgon2idPhc,
  PHC_MAX_LENGTH,
  verifyArgon2id,
  type Argon2idDerive,
} from "../../server/src/modules/auth/password/argon2id.ts";

/**
 * P1.3.2B — Argon2id nativo. Somente dados sintéticos: nenhuma senha ou hash
 * real é usado, e nenhum valor sensível é impresso.
 */

// Espião que delega ao timingSafeEqual real, para provar que a comparação o usa.
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeCrypto>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

const PASSWORD = Buffer.from(`senha-sintetica-${realRandomBytes(6).toString("hex")}`, "utf8");
const POLICY = { ...ARGON2ID_DEFAULT_PARAMS };
const b64 = (bytes: Buffer) => bytes.toString("base64").replace(/=+$/, "");
const SALT16 = b64(Buffer.alloc(16, 7));
const HASH32 = b64(Buffer.alloc(32, 9));
const phcWith = (params: string, salt = SALT16, hash = HASH32, prefix = "$argon2id$v=19") =>
  `${prefix}$${params}$${salt}$${hash}`;

/** Derivação espiã: delega à nativa e conta as chamadas. */
function spyDerive() {
  return vi.fn<Argon2idDerive>((...args) => deriveArgon2id(...args));
}

beforeEach(() => {
  vi.mocked(timingSafeEqual).mockClear();
});

describe("API nativa", () => {
  it("crypto.argon2 está disponível (Node >= 24.7)", () => {
    expect(isNativeArgon2Available()).toBe(true);
  });

  it("confere o vetor oficial do Argon2id (RFC 9106 §5.3)", async () => {
    const tag = await nativeArgon2id({
      message: Buffer.alloc(32, 0x01),
      nonce: Buffer.alloc(16, 0x02),
      secret: Buffer.alloc(8, 0x03),
      associatedData: Buffer.alloc(12, 0x04),
      parallelism: 4,
      tagLength: 32,
      memory: 32,
      passes: 3,
    });
    expect(tag.toString("hex")).toBe("0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659");
  });

  it("parâmetro inválido vira rejeição da Promise (não exceção síncrona)", async () => {
    const pending = nativeArgon2id({
      message: PASSWORD,
      nonce: Buffer.alloc(16),
      parallelism: 1,
      tagLength: 32,
      memory: 4,
      passes: 1,
    });
    await expect(pending).rejects.toMatchObject({ code: "ERR_OUT_OF_RANGE" });
  });
});

describe("PHC: geração e leitura", () => {
  it("gera $argon2id$v=19$m=19456,t=2,p=1$<sal>$<hash> com sal de 16 e hash de 32 bytes", async () => {
    const phc = await hashArgon2id(PASSWORD, POLICY);
    expect(phc).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    expect(phc).toHaveLength(97);
    const parsed = parseArgon2idPhc(phc)!;
    expect(parsed).toMatchObject({ memoryKib: 19456, passes: 2, parallelism: 1 });
    expect(parsed.salt).toHaveLength(16);
    expect(parsed.hash).toHaveLength(32);
  });

  it("encode → parse → encode é estável", () => {
    const salt = Buffer.alloc(16, 0xab);
    const hash = Buffer.alloc(32, 0xcd);
    const phc = encodeArgon2idPhc(POLICY, salt, hash);
    const parsed = parseArgon2idPhc(phc)!;
    expect(parsed.salt.equals(salt)).toBe(true);
    expect(parsed.hash.equals(hash)).toBe(true);
    expect(encodeArgon2idPhc(parsed, parsed.salt, parsed.hash)).toBe(phc);
  });

  it("sal vem de randomBytes(16) e muda a cada hash", async () => {
    const random = vi.fn((size: number) => realRandomBytes(size));
    const first = await hashArgon2id(PASSWORD, POLICY, { randomBytes: random });
    const second = await hashArgon2id(PASSWORD, POLICY, { randomBytes: random });
    expect(random).toHaveBeenCalledTimes(2);
    expect(random).toHaveBeenNthCalledWith(1, 16);
    expect(first).not.toBe(second);
    expect(parseArgon2idPhc(first)!.salt.equals(parseArgon2idPhc(second)!.salt)).toBe(false);
    expect(parseArgon2idPhc(first)!.hash.equals(parseArgon2idPhc(second)!.hash)).toBe(false);
  });

  it("recusa gerar hash com política fora dos limites", async () => {
    await expect(hashArgon2id(PASSWORD, { ...POLICY, memoryKib: 1024 })).rejects.toBeInstanceOf(RangeError);
    await expect(hashArgon2id(PASSWORD, { ...POLICY, passes: 1 })).rejects.toBeInstanceOf(RangeError);
    await expect(hashArgon2id(PASSWORD, { ...POLICY, parallelism: 64 })).rejects.toBeInstanceOf(RangeError);
  });
});

describe("verificação", () => {
  it("senha correta aceita e comparada com timingSafeEqual", async () => {
    const phc = await hashArgon2id(PASSWORD, POLICY);
    await expect(verifyArgon2id(PASSWORD, phc, POLICY)).resolves.toEqual({ ok: true, needsRehash: false });
    expect(timingSafeEqual).toHaveBeenCalledTimes(1);
  });

  it("senha incorreta rejeitada (também com timingSafeEqual)", async () => {
    const phc = await hashArgon2id(PASSWORD, POLICY);
    const wrong = Buffer.concat([PASSWORD, Buffer.from("x")]);
    await expect(verifyArgon2id(wrong, phc, POLICY)).resolves.toEqual({ ok: false, reason: "mismatch" });
    expect(timingSafeEqual).toHaveBeenCalledTimes(1);
  });

  it("mesma senha com sais diferentes: hashes diferentes, ambos conferem", async () => {
    const a = await hashArgon2id(PASSWORD, POLICY);
    const b = await hashArgon2id(PASSWORD, POLICY);
    expect(a).not.toBe(b);
    expect((await verifyArgon2id(PASSWORD, a, POLICY)).ok).toBe(true);
    expect((await verifyArgon2id(PASSWORD, b, POLICY)).ok).toBe(true);
  });
});

describe("parser estrito: entradas malformadas não executam a derivação", () => {
  const validParams = "m=19456,t=2,p=1";
  // Último caractere com bits finais não nulos: Buffer.from aceitaria, o PHC canônico não.
  const nonCanonicalHash = (() => {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const last = alphabet.indexOf(HASH32.at(-1)!);
    return HASH32.slice(0, -1) + alphabet[last | 1];
  })();

  const cases: Array<[string, unknown]> = [
    ["vazio", ""],
    ["texto qualquer", "abc"],
    ["não string (null)", null],
    ["não string (número)", 42],
    ["argon2i", phcWith(validParams, SALT16, HASH32, "$argon2i$v=19")],
    ["argon2d", phcWith(validParams, SALT16, HASH32, "$argon2d$v=19")],
    ["versão 16", phcWith(validParams, SALT16, HASH32, "$argon2id$v=16")],
    ["sem versão", `$argon2id$${validParams}$${SALT16}$${HASH32}`],
    ["bcrypt", "$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234"],
    ["bcrypt $2a$ (sintético)", `$2a$10$${"a".repeat(53)}`],
    ["parâmetros fora de ordem", phcWith("t=2,m=19456,p=1")],
    ["parâmetro duplicado", phcWith("m=19456,m=19456,t=2,p=1")],
    ["parâmetro extra (keyid)", phcWith("m=19456,t=2,p=1,keyid=abc")],
    ["parâmetro extra (data)", phcWith("m=19456,t=2,p=1,data=abc")],
    ["parâmetro ausente", phcWith("m=19456,t=2")],
    ["zero à esquerda", phcWith("m=019456,t=2,p=1")],
    ["negativo", phcWith("m=19456,t=-2,p=1")],
    ["não numérico", phcWith("m=19456,t=dois,p=1")],
    ["espaço", phcWith("m=19456, t=2,p=1")],
    ["campo extra no fim", `${phcWith(validParams)}$extra`],
    ["sem hash", `$argon2id$v=19$${validParams}$${SALT16}`],
    ["prefixo ausente", phcWith(validParams).slice(1)],
    ["espaço no fim", `${phcWith(validParams)} `],
    ["Base64 com padding", phcWith(validParams, `${SALT16}==`)],
    ["Base64url (- e _)", phcWith(validParams, SALT16.slice(0, -2) + "-_")],
    ["caractere inválido", phcWith(validParams, SALT16, `${HASH32.slice(0, -1)}*`)],
    ["Base64 não canônico", phcWith(validParams, SALT16, nonCanonicalHash)],
    // 45 caracteres (≡ 1 mod 4) não correspondem a nenhuma quantidade de bytes.
    ["Base64 de tamanho impossível", phcWith(validParams, SALT16, `${HASH32}AA`)],
    ["sal curto (8 bytes)", phcWith(validParams, b64(Buffer.alloc(8, 1)))],
    ["sal longo (65 bytes)", phcWith(validParams, b64(Buffer.alloc(65, 1)))],
    ["hash curto (16 bytes)", phcWith(validParams, SALT16, b64(Buffer.alloc(16, 1)))],
    ["hash longo (65 bytes)", phcWith(validParams, SALT16, b64(Buffer.alloc(65, 1)))],
    ["truncado", phcWith(validParams).slice(0, -5)],
    ["acima de 512 caracteres", phcWith(validParams) + "A".repeat(PHC_MAX_LENGTH)],
  ];

  it.each(cases)("%s → rejeitado", async (_label, input) => {
    expect(parseArgon2idPhc(input)).toBeNull();
    const derive = spyDerive();
    if (typeof input === "string") {
      await expect(verifyArgon2id(PASSWORD, input, POLICY, { derive })).resolves.toEqual({
        ok: false,
        reason: "malformed_hash",
      });
      expect(derive).not.toHaveBeenCalled();
    }
  });

  it("PHC válido de referência é aceito (controle)", () => {
    expect(parseArgon2idPhc(phcWith(validParams))).not.toBeNull();
  });
});

describe("limites de parâmetros: hash adulterado não força alocação nem CPU", () => {
  const { memoryKib, passes, parallelism } = ARGON2ID_LIMITS;
  const outside: Array<[string, string]> = [
    ["memória abaixo do mínimo OWASP", `m=${memoryKib.min - 1},t=2,p=1`],
    ["memória zero", "m=0,t=2,p=1"],
    ["memória acima do máximo", `m=${memoryKib.max + 1},t=2,p=1`],
    ["memória de 4 GiB", "m=4194304,t=2,p=1"],
    ["passagens abaixo do mínimo", `m=19456,t=${passes.min - 1},p=1`],
    ["passagens acima do máximo", `m=19456,t=${passes.max + 1},p=1`],
    ["paralelismo zero", "m=19456,t=2,p=0"],
    ["paralelismo acima do máximo", `m=19456,t=2,p=${parallelism.max + 1}`],
    ["número gigante", "m=9999999999,t=2,p=1"],
    ["mais de 10 dígitos", "m=12345678901,t=2,p=1"],
  ];

  it.each(outside)("%s → rejeitado sem derivar", async (_label, params) => {
    const phc = phcWith(params);
    expect(parseArgon2idPhc(phc)).toBeNull();
    const derive = spyDerive();
    await expect(verifyArgon2id(PASSWORD, phc, POLICY, { derive })).resolves.toEqual({
      ok: false,
      reason: "malformed_hash",
    });
    expect(derive).not.toHaveBeenCalled();
  });

  it("limites exatos são aceitos", () => {
    expect(parseArgon2idPhc(phcWith(`m=${memoryKib.min},t=${passes.min},p=${parallelism.min}`))).not.toBeNull();
    expect(parseArgon2idPhc(phcWith(`m=${memoryKib.max},t=${passes.max},p=${parallelism.max}`))).not.toBeNull();
  });
});

describe("needsRehash", () => {
  it("política atual mais forte (memória ou passagens) → rehash", async () => {
    const phc = await hashArgon2id(PASSWORD, POLICY);
    const stronger = { memoryKib: 47_104, passes: 2, parallelism: 1 };
    await expect(verifyArgon2id(PASSWORD, phc, stronger)).resolves.toEqual({ ok: true, needsRehash: true });
    expect(argon2idNeedsRehash(POLICY, { ...POLICY, passes: 3 })).toBe(true);
    expect(argon2idNeedsRehash(POLICY, { ...POLICY, memoryKib: 19_457 })).toBe(true);
  });

  it("parâmetros que já atendem à política → sem rehash", () => {
    expect(argon2idNeedsRehash(POLICY, POLICY)).toBe(false);
    expect(argon2idNeedsRehash({ memoryKib: 65_536, passes: 3, parallelism: 1 }, POLICY)).toBe(false);
    // Paralelismo armazenado acima da política não pede rehash só por ser diferente.
    expect(argon2idNeedsRehash({ ...POLICY, parallelism: 2 }, POLICY)).toBe(false);
  });

  it("senha errada nunca indica rehash", async () => {
    const phc = await hashArgon2id(PASSWORD, POLICY);
    const result = await verifyArgon2id(Buffer.from("outra"), phc, { ...POLICY, passes: 4 });
    expect(result).toEqual({ ok: false, reason: "mismatch" });
  });
});

describe("needsRehash considera m, t e p (P1.3.2B.1)", () => {
  const stored = { memoryKib: 19_456, passes: 2, parallelism: 1 };
  const p = (memoryKib: number, passes: number, parallelism: number) => ({ memoryKib, passes, parallelism });

  const cases: Array<[string, ReturnType<typeof p>, ReturnType<typeof p>, boolean]> = [
    // Paralelismo
    ["p armazenado inferior (1 < 2)", stored, p(19_456, 2, 2), true],
    ["p armazenado igual (1 = 1)", stored, p(19_456, 2, 1), false],
    ["p armazenado superior (4 > 2)", p(19_456, 2, 4), p(19_456, 2, 2), false],
    // Memória
    ["m inferior (19456 < 47104)", stored, p(47_104, 2, 1), true],
    ["m igual", stored, p(19_456, 2, 1), false],
    ["m superior (65536 > 19456)", p(65_536, 2, 1), p(19_456, 2, 1), false],
    // Passagens
    ["t inferior (2 < 3)", stored, p(19_456, 3, 1), true],
    ["t superior (4 > 3)", p(19_456, 4, 1), p(19_456, 3, 1), false],
    // Combinações
    ["todos inferiores", stored, p(47_104, 3, 2), true],
    ["m superior, p inferior", p(65_536, 2, 1), p(19_456, 2, 2), true],
    ["m superior, t inferior", p(65_536, 2, 1), p(19_456, 3, 1), true],
    ["t e p superiores, m inferior", p(19_456, 5, 4), p(47_104, 2, 1), true],
    ["m e t superiores, p igual", p(65_536, 4, 2), p(19_456, 2, 2), false],
    ["todos superiores", p(65_536, 4, 4), p(19_456, 2, 1), false],
    ["todos iguais", p(47_104, 3, 2), p(47_104, 3, 2), false],
  ];

  it.each(cases)("%s → %s", (_label, storedParams, policy, expected) => {
    expect(argon2idNeedsRehash(storedParams, policy)).toBe(expected);
  });

  it("exemplo da especificação: m=19456,t=2,p=1 sob política p=2 → rehash após verificação", async () => {
    const phc = await hashArgon2id(PASSWORD, POLICY);
    expect(phc.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
    await expect(verifyArgon2id(PASSWORD, phc, p(19_456, 2, 2))).resolves.toEqual({ ok: true, needsRehash: true });
    await expect(verifyArgon2id(PASSWORD, phc, POLICY)).resolves.toEqual({ ok: true, needsRehash: false });
  });

  it("hash com p superior à política continua sem rehash na verificação", async () => {
    const phc = await hashArgon2id(PASSWORD, p(19_456, 2, 2));
    await expect(verifyArgon2id(PASSWORD, phc, POLICY)).resolves.toEqual({ ok: true, needsRehash: false });
  });

  it("os padrões não mudaram", () => {
    expect(ARGON2ID_DEFAULT_PARAMS).toEqual({ memoryKib: 19_456, passes: 2, parallelism: 1 });
  });
});
