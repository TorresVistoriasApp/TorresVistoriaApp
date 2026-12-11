/**
 * Base32 da RFC 4648 (seção 6), alfabeto `A–Z2–7` (P1.5.2.1).
 *
 * Uso: exportar o segredo TOTP para o aplicativo autenticador (URI `otpauth://` e chave para digitação
 * manual). Os aplicativos esperam o alfabeto padrão, sem `=` na URI.
 *
 * Decodificação ESTRITA: aceita minúsculas e espaços/hífens de agrupamento, mas recusa caracteres fora do
 * alfabeto, padding mal posicionado, comprimento impossível e bits finais não nulos (forma não canônica).
 * Erros nunca repetem a entrada.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const DECODE_MAP: ReadonlyMap<string, number> = new Map([...ALPHABET].map((char, index) => [char, index]));
/** Comprimentos válidos do último bloco de 8 caracteres sem padding (RFC 4648, seção 6). */
const VALID_TAIL_LENGTHS = new Set([0, 2, 4, 5, 7]);

export class Base32Error extends Error {
  constructor() {
    super("Valor base32 inválido.");
    this.name = "Base32Error";
  }
}

export function encodeBase32(data: Uint8Array, options: { padding?: boolean } = {}): string {
  let output = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of data) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += ALPHABET[(buffer >>> (bits - 5)) & 31];
      bits -= 5;
    }
    buffer &= (1 << bits) - 1;
  }
  if (bits > 0) output += ALPHABET[(buffer << (5 - bits)) & 31];
  if (options.padding !== false) {
    while (output.length % 8 !== 0) output += "=";
  }
  return output;
}

export function decodeBase32(text: string): Buffer {
  if (typeof text !== "string" || text.length > 4096) throw new Base32Error();
  const compact = text.replace(/[\s-]/g, "").toUpperCase();
  const firstPad = compact.indexOf("=");
  const body = firstPad === -1 ? compact : compact.slice(0, firstPad);
  if (firstPad !== -1) {
    const padding = compact.slice(firstPad);
    // Padding só no fim, completando um bloco de 8.
    if (!/^=+$/.test(padding) || compact.length % 8 !== 0) throw new Base32Error();
  }
  if (!VALID_TAIL_LENGTHS.has(body.length % 8)) throw new Base32Error();

  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (const char of body) {
    const value = DECODE_MAP.get(char);
    if (value === undefined) throw new Base32Error();
    buffer = (buffer << 5) | value;
    bits += 5;
    if (bits >= 8) {
      bytes.push((buffer >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
    buffer &= (1 << bits) - 1;
  }
  // Bits que sobram precisam ser zero (forma canônica).
  if (buffer !== 0) throw new Base32Error();
  return Buffer.from(bytes);
}
