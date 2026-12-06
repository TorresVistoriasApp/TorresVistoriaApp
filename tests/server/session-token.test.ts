import { createHash } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, it, vi } from "vitest";
import {
  generateSessionToken,
  hashSessionToken,
  isWellFormedSessionToken,
  SESSION_TOKEN_BYTES,
  SESSION_TOKEN_LENGTH,
} from "../../server/src/modules/auth/session/session-token.ts";

/** P1.3.3B — token opaco de sessão. Somente valores sintéticos. */

describe("geração", () => {
  it("usa 32 bytes aleatórios e gera Base64URL canônico de 43 caracteres", () => {
    const random = vi.fn((size: number) => Buffer.alloc(size, 0xfb));
    const token = generateSessionToken(random).reveal();
    expect(random).toHaveBeenCalledWith(SESSION_TOKEN_BYTES);
    expect(token).toHaveLength(SESSION_TOKEN_LENGTH);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(token, "base64url")).toEqual(Buffer.alloc(32, 0xfb));
    expect(isWellFormedSessionToken(token)).toBe(true);
  });

  it("tokens reais são distintos e decodificam para 32 bytes", () => {
    const tokens = new Set(Array.from({ length: 200 }, () => generateSessionToken().reveal()));
    expect(tokens.size).toBe(200);
    for (const token of tokens) {
      expect(isWellFormedSessionToken(token)).toBe(true);
      expect(Buffer.from(token, "base64url")).toHaveLength(32);
    }
  });

  it("entropia estrutural: bytes variados ao longo de muitos tokens", () => {
    const seen = new Set<number>();
    for (let i = 0; i < 64; i++) for (const byte of Buffer.from(generateSessionToken().reveal(), "base64url")) seen.add(byte);
    // 2048 bytes aleatórios cobrem praticamente todos os 256 valores; um gerador fixo daria poucos.
    expect(seen.size).toBeGreaterThan(200);
  });

  it("fonte aleatória com tamanho errado é recusada", () => {
    expect(() => generateSessionToken(() => Buffer.alloc(16))).toThrow(/tamanho/);
  });

  it("o token é um Secret: não aparece em JSON, template ou inspect", () => {
    const secret = generateSessionToken();
    const token = secret.reveal();
    expect(JSON.stringify({ secret })).not.toContain(token);
    expect(`${secret}`).not.toContain(token);
    expect(inspect(secret)).not.toContain(token);
  });
});

describe("validação estrita do formato", () => {
  const valid = Buffer.alloc(32, 7).toString("base64url");
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  // Último caractere com bits finais não nulos: decodifica igual, mas não é canônico.
  const nonCanonical = valid.slice(0, -1) + alphabet[alphabet.indexOf(valid.at(-1)!) | 1];

  it.each([
    ["vazio", ""],
    ["curto (42)", valid.slice(0, 42)],
    ["longo (44)", `${valid}A`],
    ["com padding", `${valid}=`],
    ["Base64 padrão (+ e /)", `${valid.slice(0, 41)}+/`],
    ["espaço", ` ${valid.slice(1)}`],
    ["aspas", `"${valid.slice(2)}"`],
    ["não canônico", nonCanonical],
    ["não string", 12345],
    ["nulo", null],
  ])("%s → recusado", (_label, value) => {
    expect(isWellFormedSessionToken(value)).toBe(false);
  });

  it("controle: token válido aceito", () => {
    expect(isWellFormedSessionToken(valid)).toBe(true);
  });
});

describe("hash para persistência", () => {
  it("SHA-256 de 32 bytes, determinístico e igual ao do texto do token", () => {
    const token = generateSessionToken().reveal();
    const hash = hashSessionToken(token);
    expect(hash).toHaveLength(32);
    expect(hash.equals(hashSessionToken(token))).toBe(true);
    expect(hash.equals(createHash("sha256").update(token, "ascii").digest())).toBe(true);
    expect(hash.toString("base64url")).not.toBe(token);
  });

  it("tokens diferentes → hashes diferentes", () => {
    const a = hashSessionToken(generateSessionToken().reveal());
    const b = hashSessionToken(generateSessionToken().reveal());
    expect(a.equals(b)).toBe(false);
  });

  it("token malformado não é hasheado", () => {
    expect(() => hashSessionToken("abc")).toThrow(TypeError);
  });
});
