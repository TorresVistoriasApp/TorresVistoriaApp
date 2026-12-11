import { describe, expect, it } from "vitest";
import { decodeBase32 } from "../../server/src/modules/auth/mfa/base32.ts";
import {
  TOTP_PARAMS,
  buildOtpauthUri,
  generateTotpSecret,
  hotp,
  totpAt,
  totpStep,
  verifyTotp,
} from "../../server/src/modules/auth/mfa/totp.ts";

/** P1.5.2.1 — HOTP (RFC 4226) e TOTP (RFC 6238) com os vetores oficiais; regras do produto (D6). */

const SEED_SHA1 = Buffer.from("12345678901234567890", "ascii");
const SEED_SHA256 = Buffer.from("12345678901234567890123456789012", "ascii");
const SEED_SHA512 = Buffer.from("1234567890123456789012345678901234567890123456789012345678901234", "ascii");

/** RFC 4226, Apêndice D (HOTP, 6 dígitos, contadores 0..9). */
const RFC_4226: readonly string[] = ["755224", "287082", "359152", "969429", "338314", "254676", "287922", "162583", "399871", "520489"];

/** RFC 6238, Apêndice B (TOTP, 8 dígitos, período 30 s): [tempo em segundos, SHA-1, SHA-256, SHA-512]. */
const RFC_6238: ReadonlyArray<[number, string, string, string]> = [
  [59, "94287082", "46119246", "90693936"],
  [1111111109, "07081804", "68084774", "25091201"],
  [1111111111, "14050471", "67062674", "99943326"],
  [1234567890, "89005924", "91819424", "93441116"],
  [2000000000, "69279037", "90698825", "38618901"],
  [20000000000, "65353130", "77737706", "47863826"],
];

describe("HOTP (RFC 4226)", () => {
  it.each(RFC_4226.map((code, counter) => [counter, code] as const))("contador %i → %s", (counter, code) => {
    expect(hotp(SEED_SHA1, counter)).toBe(code);
  });
});

describe("TOTP (RFC 6238, Apêndice B)", () => {
  it.each(RFC_6238)("T=%i: SHA-1 %s, SHA-256 %s, SHA-512 %s (8 dígitos)", (seconds, sha1, sha256, sha512) => {
    const nowMs = seconds * 1000;
    expect(totpAt(SEED_SHA1, nowMs, { digits: 8 })).toBe(sha1);
    expect(totpAt(SEED_SHA256, nowMs, { digits: 8, algorithm: "sha256" })).toBe(sha256);
    expect(totpAt(SEED_SHA512, nowMs, { digits: 8, algorithm: "sha512" })).toBe(sha512);
  });

  it("parâmetros do produto: SHA-1, 6 dígitos (os 6 finais do vetor de 8), 30 s", () => {
    expect(TOTP_PARAMS).toEqual({ algorithm: "SHA1", digits: 6, periodSeconds: 30, window: 1, secretBytes: 20 });
    expect(Object.isFrozen(TOTP_PARAMS)).toBe(true);
    for (const [seconds, sha1] of RFC_6238) expect(totpAt(SEED_SHA1, seconds * 1000)).toBe(sha1.slice(-6));
    expect(totpStep(59_000)).toBe(1);
    expect(totpStep(1111111109 * 1000)).toBe(37037036);
  });
});

describe("verifyTotp — janela ±1 e bloqueio de reuso", () => {
  const secret = SEED_SHA1;
  const nowMs = 1_234_567_890_000;
  const current = totpStep(nowMs);
  const codeAt = (step: number) => hotp(secret, step);

  it("aceita o passo atual, o anterior e o seguinte, devolvendo o passo", () => {
    for (const delta of [-1, 0, 1]) {
      expect(verifyTotp(secret, codeAt(current + delta), { nowMs })).toEqual({ ok: true, step: current + delta });
    }
  });

  it("recusa fora da janela (±2 e além)", () => {
    for (const delta of [-3, -2, 2, 3, 10]) expect(verifyTotp(secret, codeAt(current + delta), { nowMs })).toEqual({ ok: false });
  });

  it("bordas do período: o mesmo código vale no início e no fim do passo", () => {
    const start = current * 30_000;
    expect(verifyTotp(secret, codeAt(current), { nowMs: start })).toEqual({ ok: true, step: current });
    expect(verifyTotp(secret, codeAt(current), { nowMs: start + 29_999 })).toEqual({ ok: true, step: current });
    // Dois passos depois, o código saiu da janela.
    expect(verifyTotp(secret, codeAt(current), { nowMs: start + 60_000 })).toEqual({ ok: false });
  });

  it("reuso: passo igual ou anterior ao último usado é recusado; passo maior é aceito", () => {
    expect(verifyTotp(secret, codeAt(current), { nowMs, lastUsedStep: current })).toEqual({ ok: false });
    expect(verifyTotp(secret, codeAt(current - 1), { nowMs, lastUsedStep: current - 1 })).toEqual({ ok: false });
    expect(verifyTotp(secret, codeAt(current), { nowMs, lastUsedStep: current - 1 })).toEqual({ ok: true, step: current });
    expect(verifyTotp(secret, codeAt(current + 1), { nowMs, lastUsedStep: current })).toEqual({ ok: true, step: current + 1 });
  });

  it.each([
    ["5 dígitos", "12345"],
    ["7 dígitos", "1234567"],
    ["letras", "abcdef"],
    ["espaço", " 287082"],
    ["vazio", ""],
  ])("formato inválido (%s) → recusado, sem exceção", (_label, code) => {
    expect(verifyTotp(secret, code, { nowMs })).toEqual({ ok: false });
  });

  it("valor que não é texto → recusado; código errado → recusado", () => {
    expect(verifyTotp(secret, 287082 as unknown as string, { nowMs })).toEqual({ ok: false });
    const wrong = String((Number(codeAt(current)) + 1) % 1_000_000).padStart(6, "0");
    expect(verifyTotp(secret, wrong, { nowMs }).ok).toBe(false);
  });

  it("perto da época (passo 0) não lança e não aceita passo negativo", () => {
    expect(verifyTotp(secret, codeAt(0), { nowMs: 0 })).toEqual({ ok: true, step: 0 });
    expect(verifyTotp(secret, codeAt(1), { nowMs: 0 })).toEqual({ ok: true, step: 1 });
  });

  it("entradas de programação inválidas lançam (segredo curto, último passo inválido, instante inválido)", () => {
    expect(() => verifyTotp(Buffer.alloc(10, 1), "123456", { nowMs })).toThrow(RangeError);
    expect(() => verifyTotp(secret, "123456", { nowMs, lastUsedStep: -1 })).toThrow(RangeError);
    expect(() => verifyTotp(secret, "123456", { nowMs: Number.NaN })).toThrow(RangeError);
    expect(() => hotp(secret, -1)).toThrow(RangeError);
    expect(() => hotp(secret, 0, { digits: 5 })).toThrow(RangeError);
  });
});

describe("segredo TOTP", () => {
  it("160 bits, sempre distinto, sem viés grosseiro de bits", () => {
    const secrets = Array.from({ length: 300 }, () => generateTotpSecret());
    for (const secret of secrets) expect(secret.length).toBe(20);
    expect(new Set(secrets.map((secret) => secret.toString("hex"))).size).toBe(secrets.length);
    let ones = 0;
    for (const secret of secrets) for (const byte of secret) ones += byte.toString(2).split("").filter((bit) => bit === "1").length;
    const ratio = ones / (secrets.length * 160);
    expect(ratio).toBeGreaterThan(0.47);
    expect(ratio).toBeLessThan(0.53);
  });
});

describe("URI otpauth://", () => {
  it("formato Key Uri: rótulo emissor:conta, segredo base32 sem padding, parâmetros do produto", () => {
    const secret = generateTotpSecret();
    const uri = buildOtpauthUri({ issuer: "Torres Vistoria", accountName: "pessoa@exemplo.test", secret });
    const url = new URL(uri);
    expect(url.protocol).toBe("otpauth:");
    expect(url.host).toBe("totp");
    expect(decodeURIComponent(url.pathname)).toBe("/Torres Vistoria:pessoa@exemplo.test");
    expect(url.searchParams.get("issuer")).toBe("Torres Vistoria");
    expect(url.searchParams.get("algorithm")).toBe("SHA1");
    expect(url.searchParams.get("digits")).toBe("6");
    expect(url.searchParams.get("period")).toBe("30");
    const encoded = url.searchParams.get("secret")!;
    expect(encoded).not.toContain("=");
    expect(decodeBase32(encoded).equals(secret)).toBe(true);
  });

  it("emissor ou conta vazios/grandes e segredo curto são recusados", () => {
    const secret = generateTotpSecret();
    expect(() => buildOtpauthUri({ issuer: " ", accountName: "a@b.test", secret })).toThrow(RangeError);
    expect(() => buildOtpauthUri({ issuer: "Torres", accountName: "", secret })).toThrow(RangeError);
    expect(() => buildOtpauthUri({ issuer: "x".repeat(65), accountName: "a@b.test", secret })).toThrow(RangeError);
    expect(() => buildOtpauthUri({ issuer: "Torres", accountName: "a@b.test", secret: Buffer.alloc(8, 7) })).toThrow(RangeError);
  });
});
