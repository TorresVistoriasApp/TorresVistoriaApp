import { describe, expect, it } from "vitest";
import { REDACTED, isSensitiveKey, sanitizeLogObject, scrubString, serializeError } from "../../server/src/infra/logging/sanitize.ts";
import { encodeBase32 } from "../../server/src/modules/auth/mfa/base32.ts";
import { MfaCryptoError } from "../../server/src/modules/auth/mfa/mfa-crypto-error.ts";
import { generateRecoveryCodes } from "../../server/src/modules/auth/mfa/recovery-codes.ts";
import { buildOtpauthUri, generateTotpSecret } from "../../server/src/modules/auth/mfa/totp.ts";
import { openTotpSecret, sealTotpSecret } from "../../server/src/modules/auth/mfa/totp-secret-box.ts";
import { fakeMfaKeyRing } from "./support/mfa-keys.ts";

/** P1.5.2.1 — logs nunca carregam segredo TOTP, URI otpauth, códigos ou material cifrado. */

const ACCOUNT = "0f0e0d0c-0b0a-4908-8706-050403020100";
const FACTOR = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("chaves sensíveis de MFA", () => {
  it("valores de otp, totp, otpauth, recoveryCode, mfaCode, mfaSecret, oneTimePassword e ciphertext são mascarados", () => {
    const secret = generateTotpSecret();
    const uri = buildOtpauthUri({ issuer: "Torres Vistoria", accountName: "pessoa@exemplo.test", secret });
    const logged = sanitizeLogObject({
      otp: "123456",
      totpCode: "654321",
      otpauthUri: uri,
      recoveryCode: generateRecoveryCodes()[0],
      recovery_codes: generateRecoveryCodes(),
      mfaCode: "111222",
      mfa_secret: encodeBase32(secret),
      oneTimePassword: "333444",
      secretCiphertext: "qualquer",
    }) as Record<string, unknown>;
    for (const value of Object.values(logged)) expect(value).toBe(REDACTED);
  });

  it("chaves comuns NÃO são atingidas (code de erro, notPermitted, footprint, factorId)", () => {
    const logged = sanitizeLogObject({ code: "MFA_REQUIRED", notPermitted: true, footprint: 3 }) as Record<string, unknown>;
    expect(logged).toEqual({ code: "MFA_REQUIRED", notPermitted: true, footprint: 3 });
    // A CHAVE factorId não é sensível (o valor uuid em texto já é mascarado pela regra antiga de tokens longos).
    for (const key of ["code", "notPermitted", "footprint", "factorId", "keyVersion"]) expect(isSensitiveKey(key), key).toBe(false);
  });
});

describe("texto livre", () => {
  it("URI otpauth:// inteira é descartada (o segredo não sobra)", () => {
    const secret = generateTotpSecret();
    const uri = buildOtpauthUri({ issuer: "Torres", accountName: "conta", secret });
    const scrubbed = scrubString(`cadastro iniciado ${uri} fim`);
    expect(scrubbed).not.toContain(encodeBase32(secret, { padding: false }));
    expect(scrubbed).not.toContain("otpauth");
    expect(scrubbed).toContain("cadastro iniciado");
    expect(scrubbed).toContain("fim");
  });

  it("segredo base32 solto (32 símbolos) já é coberto pela máscara de tokens longos", () => {
    const encoded = encodeBase32(generateTotpSecret(), { padding: false });
    expect(scrubString(`segredo ${encoded}`)).not.toContain(encoded);
  });

  it("código de recuperação no formato de exibição é mascarado; grupos colados a outro hífen e datas ficam intactos", () => {
    const [code] = generateRecoveryCodes();
    expect(scrubString(`usou ${code}.`)).toBe(`usou ${REDACTED}.`);
    // Grupos 4-4-4 colados a outro hífen (trechos de UUID e afins) não são confundidos com código.
    expect(scrubString("lote e89b-12d3-a456-4266 ok")).toBe("lote e89b-12d3-a456-4266 ok");
    expect(scrubString("versão 2026-12-11 ok")).toBe("versão 2026-12-11 ok");
  });
});

describe("erros criptográficos", () => {
  it("MfaCryptoError serializado não contém segredo, ciphertext nem identificadores", () => {
    const ring = fakeMfaKeyRing(1, [1, 11]);
    const secret = generateTotpSecret();
    const sealed = sealTotpSecret(secret, { accountId: ACCOUNT, factorId: FACTOR }, ring);
    const tampered = { ...sealed, ciphertext: Buffer.from(sealed.ciphertext).fill(0, 0, 4) };
    let error: unknown;
    try {
      openTotpSecret(tampered, { accountId: ACCOUNT, factorId: FACTOR }, ring);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(MfaCryptoError);
    const serialized = JSON.stringify(serializeError(error));
    expect(serialized).toContain("Falha na proteção do fator de autenticação.");
    for (const sensitive of [secret.toString("hex"), sealed.ciphertext.toString("hex"), sealed.nonce.toString("hex"), ACCOUNT, FACTOR]) {
      expect(serialized).not.toContain(sensitive);
    }
  });

  it("Buffers (segredo, nonce, ciphertext) nunca são serializados em claro", () => {
    expect(sanitizeLogObject({ nonce: generateTotpSecret(), data: generateTotpSecret() })).toEqual({ nonce: "[binary]", data: "[binary]" });
  });
});
