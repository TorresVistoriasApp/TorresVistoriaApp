import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Base32Error, decodeBase32, encodeBase32 } from "../../server/src/modules/auth/mfa/base32.ts";

/** P1.5.2.1 — Base32 da RFC 4648 (seção 6), validado pelos vetores da seção 10. */

const RFC_4648_VECTORS: ReadonlyArray<[string, string]> = [
  ["", ""],
  ["f", "MY======"],
  ["fo", "MZXQ===="],
  ["foo", "MZXW6==="],
  ["foob", "MZXW6YQ="],
  ["fooba", "MZXW6YTB"],
  ["foobar", "MZXW6YTBOI======"],
];

describe("base32 (RFC 4648)", () => {
  it.each(RFC_4648_VECTORS)("vetor oficial %j ↔ %j", (plain, encoded) => {
    expect(encodeBase32(Buffer.from(plain, "ascii"))).toBe(encoded);
    expect(decodeBase32(encoded).toString("ascii")).toBe(plain);
  });

  it("sem padding (formato da URI otpauth) e decodificação tolerante a minúsculas e agrupamento", () => {
    expect(encodeBase32(Buffer.from("foobar"), { padding: false })).toBe("MZXW6YTBOI");
    expect(decodeBase32("MZXW6YTBOI").toString()).toBe("foobar");
    expect(decodeBase32("mzxw 6ytb-oi").toString()).toBe("foobar");
  });

  it("ida e volta com bytes aleatórios de vários tamanhos", () => {
    for (let size = 0; size <= 40; size++) {
      const data = randomBytes(size);
      expect(decodeBase32(encodeBase32(data)).equals(data)).toBe(true);
      expect(decodeBase32(encodeBase32(data, { padding: false })).equals(data)).toBe(true);
    }
  });

  it.each([
    ["caractere fora do alfabeto (0)", "MZXW0==="],
    ["caractere fora do alfabeto (1)", "MZXW1==="],
    ["caractere fora do alfabeto (8)", "MZXW8==="],
    ["pontuação", "MZXW!==="],
    ["padding no meio", "MY==MZXQ"],
    ["padding sem completar bloco", "MY="],
    ["comprimento impossível (1)", "M"],
    ["comprimento impossível (3)", "MZX"],
    ["comprimento impossível (6)", "MZXW6Y"],
    ["bits finais não nulos (forma não canônica)", "MZ"],
  ])("recusa %s, sem repetir a entrada", (_label, input) => {
    let error: unknown;
    try {
      decodeBase32(input);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Base32Error);
    expect((error as Error).message).toBe("Valor base32 inválido.");
  });

  it("entrada que não é texto ou grande demais é recusada", () => {
    expect(() => decodeBase32(undefined as unknown as string)).toThrow(Base32Error);
    expect(() => decodeBase32("A".repeat(5000))).toThrow(Base32Error);
  });
});
