import { describe, expect, it } from "vitest";
import { MfaCryptoError, type MfaCryptoFailure } from "../../server/src/modules/auth/mfa/mfa-crypto-error.ts";
import { generateTotpSecret } from "../../server/src/modules/auth/mfa/totp.ts";
import {
  needsReencryption,
  openTotpSecret,
  reencryptTotpSecret,
  sealTotpSecret,
  type SealedTotpSecret,
} from "../../server/src/modules/auth/mfa/totp-secret-box.ts";
import { fakeMfaKeyRing } from "./support/mfa-keys.ts";

/** P1.5.2.1 — AES-256-GCM do segredo TOTP, AAD conta + fator + versão, rotação de chave. */

const ACCOUNT = "0f0e0d0c-0b0a-4908-8706-050403020100";
const OTHER_ACCOUNT = "1f1e1d1c-1b1a-4918-8716-151413121110";
const FACTOR = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
const OTHER_FACTOR = "aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff";
const CONTEXT = { accountId: ACCOUNT, factorId: FACTOR };
const V1 = fakeMfaKeyRing(1, [1, 11]);

function failure(run: () => unknown): MfaCryptoFailure {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(MfaCryptoError);
    expect((error as Error).message).toBe("Falha na proteção do fator de autenticação.");
    return (error as MfaCryptoError).reason;
  }
  throw new Error("deveria ter falhado");
}

const flip = (buffer: Buffer, index: number) => {
  const copy = Buffer.from(buffer);
  copy[index] = copy[index]! ^ 0x01;
  return copy;
};

describe("cifrar e decifrar", () => {
  it("ida e volta com a versão ativa; nonce de 12 bytes; etiqueta de 16 bytes anexada", () => {
    const secret = generateTotpSecret();
    const sealed = sealTotpSecret(secret, CONTEXT, V1);
    expect(sealed.keyVersion).toBe(1);
    expect(sealed.nonce.length).toBe(12);
    expect(sealed.ciphertext.length).toBe(secret.length + 16);
    expect(sealed.ciphertext.includes(secret)).toBe(false);
    expect(openTotpSecret(sealed, CONTEXT, V1).equals(secret)).toBe(true);
  });

  it("cada cifragem usa nonce novo (mesmo segredo → ciphertexts diferentes)", () => {
    const secret = generateTotpSecret();
    const first = sealTotpSecret(secret, CONTEXT, V1);
    const second = sealTotpSecret(secret, CONTEXT, V1);
    expect(first.nonce.equals(second.nonce)).toBe(false);
    expect(first.ciphertext.equals(second.ciphertext)).toBe(false);
  });

  it("identificadores em maiúsculas são normalizados no AAD", () => {
    const secret = generateTotpSecret();
    const sealed = sealTotpSecret(secret, { accountId: ACCOUNT.toUpperCase(), factorId: FACTOR.toUpperCase() }, V1);
    expect(openTotpSecret(sealed, CONTEXT, V1).equals(secret)).toBe(true);
  });
});

describe("recusa (autenticação GCM e formato)", () => {
  const secret = generateTotpSecret();
  const sealed = sealTotpSecret(secret, CONTEXT, V1);

  it.each([
    ["ciphertext adulterado", { ...sealed, ciphertext: flip(sealed.ciphertext, 0) }],
    ["etiqueta adulterada", { ...sealed, ciphertext: flip(sealed.ciphertext, sealed.ciphertext.length - 1) }],
    ["nonce adulterado", { ...sealed, nonce: flip(sealed.nonce, 3) }],
  ])("%s → authentication_failed", (_label, tampered) => {
    expect(failure(() => openTotpSecret(tampered as SealedTotpSecret, CONTEXT, V1))).toBe("authentication_failed");
  });

  it("AAD diferente (outra conta, outro fator) → authentication_failed", () => {
    expect(failure(() => openTotpSecret(sealed, { accountId: OTHER_ACCOUNT, factorId: FACTOR }, V1))).toBe("authentication_failed");
    expect(failure(() => openTotpSecret(sealed, { accountId: ACCOUNT, factorId: OTHER_FACTOR }, V1))).toBe("authentication_failed");
  });

  it("versão trocada com a MESMA chave (isola o AAD) → authentication_failed", () => {
    const sameKeyTwice = fakeMfaKeyRing(1, [1, 11], [2, 11]);
    expect(failure(() => openTotpSecret({ ...sealed, keyVersion: 2 }, CONTEXT, sameKeyTwice))).toBe("authentication_failed");
  });

  it("chave errada na mesma versão → authentication_failed", () => {
    expect(failure(() => openTotpSecret(sealed, CONTEXT, fakeMfaKeyRing(1, [1, 99])))).toBe("authentication_failed");
  });

  it("versão desconhecida → unknown_key_version", () => {
    expect(failure(() => openTotpSecret({ ...sealed, keyVersion: 7 }, CONTEXT, V1))).toBe("unknown_key_version");
  });

  it.each([
    ["nonce de 11 bytes", { ...sealed, nonce: sealed.nonce.subarray(0, 11) }],
    ["ciphertext só com etiqueta", { ...sealed, ciphertext: sealed.ciphertext.subarray(0, 16) }],
    ["ciphertext ausente", { ...sealed, ciphertext: undefined }],
  ])("%s → malformed_input", (_label, broken) => {
    expect(failure(() => openTotpSecret(broken as unknown as SealedTotpSecret, CONTEXT, V1))).toBe("malformed_input");
  });

  it("contexto que não é uuid → malformed_input; sem chaves → keys_unavailable", () => {
    expect(failure(() => sealTotpSecret(secret, { accountId: "conta", factorId: FACTOR }, V1))).toBe("malformed_input");
    expect(failure(() => openTotpSecret(sealed, { accountId: ACCOUNT, factorId: "" }, V1))).toBe("malformed_input");
    expect(failure(() => sealTotpSecret(secret, CONTEXT, null))).toBe("keys_unavailable");
    expect(failure(() => openTotpSecret(sealed, CONTEXT, null))).toBe("keys_unavailable");
    expect(failure(() => sealTotpSecret(Buffer.alloc(8, 1), CONTEXT, V1))).toBe("malformed_input");
  });

  it("o erro não carrega segredo, ciphertext nem chave", () => {
    let error: unknown;
    try {
      openTotpSecret({ ...sealed, ciphertext: flip(sealed.ciphertext, 2) }, CONTEXT, V1);
    } catch (caught) {
      error = caught;
    }
    const text = `${String(error)} ${JSON.stringify(error)} ${(error as Error).stack ?? ""}`;
    for (const sensitive of [secret.toString("hex"), secret.toString("base64"), sealed.ciphertext.toString("hex"), ACCOUNT, FACTOR]) {
      expect(text).not.toContain(sensitive);
    }
  });
});

describe("rotação da chave de criptografia", () => {
  it("registro da v1 continua legível com v2 ativa; recifragem passa para v2; v1 removida só depois", () => {
    const secret = generateTotpSecret();
    const sealedV1 = sealTotpSecret(secret, CONTEXT, V1);
    const rotated = fakeMfaKeyRing(2, [1, 11], [2, 22]);

    expect(needsReencryption(sealedV1, rotated)).toBe(true);
    expect(openTotpSecret(sealedV1, CONTEXT, rotated).equals(secret)).toBe(true);

    const sealedV2 = reencryptTotpSecret(sealedV1, CONTEXT, rotated);
    expect(sealedV2.keyVersion).toBe(2);
    expect(needsReencryption(sealedV2, rotated)).toBe(false);
    expect(sealedV2.nonce.equals(sealedV1.nonce)).toBe(false);

    const onlyV2 = fakeMfaKeyRing(2, [2, 22]);
    expect(openTotpSecret(sealedV2, CONTEXT, onlyV2).equals(secret)).toBe(true);
    // Registro que não foi migrado fica inutilizável se a v1 sair cedo demais (falha fechada).
    expect(failure(() => openTotpSecret(sealedV1, CONTEXT, onlyV2))).toBe("unknown_key_version");
  });

  it("novas cifragens usam sempre a versão ativa", () => {
    expect(sealTotpSecret(generateTotpSecret(), CONTEXT, fakeMfaKeyRing(3, [1, 11], [3, 33])).keyVersion).toBe(3);
  });
});
