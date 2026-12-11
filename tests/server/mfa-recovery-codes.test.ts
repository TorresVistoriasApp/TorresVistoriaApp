import { describe, expect, it } from "vitest";
import { MfaCryptoError } from "../../server/src/modules/auth/mfa/mfa-crypto-error.ts";
import {
  RECOVERY_CODE_COUNT,
  RECOVERY_CODE_ENTROPY_BITS,
  generateRecoveryCodes,
  hashRecoveryCode,
  normalizeRecoveryCode,
  recoveryCodeLookupHashes,
  recoveryCodeMatches,
} from "../../server/src/modules/auth/mfa/recovery-codes.ts";
import { fakeMfaKeyRing } from "./support/mfa-keys.ts";

/** P1.5.2.1 — códigos de recuperação (D7): 10 × 60 bits, HMAC-SHA-256 versionado, rotação sem perda silenciosa. */

const ACCOUNT = "0f0e0d0c-0b0a-4908-8706-050403020100";
const OTHER_ACCOUNT = "1f1e1d1c-1b1a-4918-8716-151413121110";
const DISPLAY = /^[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}-[0-9A-HJKMNP-TV-Z]{4}$/;
const V1 = fakeMfaKeyRing(1, [1, 101]);

describe("geração", () => {
  it("10 códigos distintos, 12 símbolos de Crockford (60 bits) no formato XXXX-XXXX-XXXX", () => {
    const codes = generateRecoveryCodes();
    expect(RECOVERY_CODE_COUNT).toBe(10);
    expect(RECOVERY_CODE_ENTROPY_BITS).toBe(60);
    expect(codes).toHaveLength(10);
    expect(new Set(codes).size).toBe(10);
    for (const code of codes) expect(code).toMatch(DISPLAY);
  });

  it("todos os 32 símbolos aparecem e I, L, O, U nunca aparecem (amostra grande)", () => {
    const symbols = new Set<string>();
    for (let batch = 0; batch < 50; batch++) for (const code of generateRecoveryCodes()) for (const char of code.replace(/-/g, "")) symbols.add(char);
    expect(symbols.size).toBe(32);
    for (const forbidden of ["I", "L", "O", "U"]) expect(symbols.has(forbidden)).toBe(false);
  });

  it("lotes diferentes não se repetem", () => {
    const all = Array.from({ length: 20 }, () => generateRecoveryCodes()).flat();
    expect(new Set(all).size).toBe(all.length);
  });
});

describe("normalização (digitação tolerante)", () => {
  it.each([
    ["abcd-efgh-jkmn", "ABCDEFGHJKMN"],
    ["ABCD EFGH JKMN", "ABCDEFGHJKMN"],
    ["abcdefghjkmn", "ABCDEFGHJKMN"],
    ["O0O0-IIII-LLLL", "000011111111"],
  ])("%j → %j", (input, expected) => {
    expect(normalizeRecoveryCode(input)).toBe(expected);
  });

  it.each([
    ["curto", "ABCD-EFGH-JKM"],
    ["longo", "ABCD-EFGH-JKMNP"],
    ["U fora do alfabeto", "ABCD-EFGH-JKMU"],
    ["pontuação", "ABCD-EFGH-JKM!"],
    ["muito grande", "A".repeat(100)],
  ])("recusa %s", (_label, input) => {
    expect(normalizeRecoveryCode(input)).toBeNull();
  });

  it("valor que não é texto → null", () => {
    expect(normalizeRecoveryCode(123456789012)).toBeNull();
    expect(normalizeRecoveryCode(undefined)).toBeNull();
  });
});

describe("hash (HMAC-SHA-256 com a versão ativa)", () => {
  const [code] = generateRecoveryCodes();

  it("32 bytes, determinístico, gravado com a versão ativa; formato de exibição e compacto dão o mesmo hash", () => {
    const stored = hashRecoveryCode(ACCOUNT, code!, V1);
    expect(stored.keyVersion).toBe(1);
    expect(stored.hash.length).toBe(32);
    expect(hashRecoveryCode(ACCOUNT, code!.replace(/-/g, "").toLowerCase(), V1).hash.equals(stored.hash)).toBe(true);
  });

  it("outra conta ou outra chave → outro hash (o hash não é o código nem reaproveitável)", () => {
    const stored = hashRecoveryCode(ACCOUNT, code!, V1).hash;
    expect(hashRecoveryCode(OTHER_ACCOUNT, code!, V1).hash.equals(stored)).toBe(false);
    expect(hashRecoveryCode(ACCOUNT, code!, fakeMfaKeyRing(1, [1, 202])).hash.equals(stored)).toBe(false);
    expect(stored.toString("utf8")).not.toContain(code!.replace(/-/g, ""));
  });

  it("código malformado, conta inválida ou sem chaves → MfaCryptoError genérico", () => {
    expect(() => hashRecoveryCode(ACCOUNT, "nao-e-codigo", V1)).toThrow(MfaCryptoError);
    expect(() => hashRecoveryCode("conta", code!, V1)).toThrow(MfaCryptoError);
    expect(() => hashRecoveryCode(ACCOUNT, code!, null)).toThrow(MfaCryptoError);
  });
});

describe("verificação e busca", () => {
  const codes = generateRecoveryCodes();
  const stored = codes.map((code) => hashRecoveryCode(ACCOUNT, code, V1));

  it("o código certo confere; código errado, de outra conta ou hash corrompido não", () => {
    expect(recoveryCodeMatches(stored[0]!, ACCOUNT, codes[0], V1)).toBe(true);
    expect(recoveryCodeMatches(stored[0]!, ACCOUNT, codes[1], V1)).toBe(false);
    expect(recoveryCodeMatches(stored[0]!, OTHER_ACCOUNT, codes[0], V1)).toBe(false);
    expect(recoveryCodeMatches({ keyVersion: 1, hash: stored[0]!.hash.subarray(0, 31) }, ACCOUNT, codes[0], V1)).toBe(false);
    expect(recoveryCodeMatches(stored[0]!, ACCOUNT, "lixo", V1)).toBe(false);
  });

  it("candidatos de busca: um por versão do conjunto, a ativa primeiro; entrada inválida → nenhum", () => {
    const ring = fakeMfaKeyRing(2, [1, 101], [2, 202], [3, 303]);
    const candidates = recoveryCodeLookupHashes(ACCOUNT, codes[0], ring);
    expect(candidates.map((candidate) => candidate.keyVersion)).toEqual([2, 1, 3]);
    expect(recoveryCodeLookupHashes(ACCOUNT, "nao-e-codigo", ring)).toEqual([]);
  });
});

describe("rotação da chave HMAC (sem invalidar em silêncio)", () => {
  it("códigos da v1 continuam localizáveis com v2 ativa; lote novo usa v2; tirar a v1 cedo demais os invalida", () => {
    const [oldCode] = generateRecoveryCodes();
    const storedV1 = hashRecoveryCode(ACCOUNT, oldCode!, V1);
    const rotated = fakeMfaKeyRing(2, [1, 101], [2, 202]);

    // Busca "no banco": versão + hash precisam coincidir com algum candidato.
    const found = (stored: typeof storedV1, ring: typeof rotated, input: string) =>
      recoveryCodeLookupHashes(ACCOUNT, input, ring).some(
        (candidate) => candidate.keyVersion === stored.keyVersion && candidate.hash.equals(stored.hash),
      );
    expect(found(storedV1, rotated, oldCode!)).toBe(true);
    expect(recoveryCodeMatches(storedV1, ACCOUNT, oldCode!, rotated)).toBe(true);

    const [newCode] = generateRecoveryCodes();
    const storedV2 = hashRecoveryCode(ACCOUNT, newCode!, rotated);
    expect(storedV2.keyVersion).toBe(2);
    expect(found(storedV2, rotated, newCode!)).toBe(true);

    const onlyV2 = fakeMfaKeyRing(2, [2, 202]);
    expect(found(storedV1, onlyV2, oldCode!)).toBe(false);
    expect(recoveryCodeMatches(storedV1, ACCOUNT, oldCode!, onlyV2)).toBe(false);
    expect(found(storedV2, onlyV2, newCode!)).toBe(true);
  });
});
