/**
 * Gerador de QR Code (ISO/IEC 18004), local e sem dependências: o conteúdo nunca sai do navegador. Existe para o
 * segredo do autenticador (`otpauth://`), que não pode passar por nenhum serviço externo.
 *
 * Só o necessário: modo byte (UTF-8), correção de erros nível M, versões 1 a 20 (até 666 bytes).
 */

/** Matriz quadrada: `true` = módulo escuro. */
export type QrMatrix = readonly (readonly boolean[])[];

const MAX_VERSION = 20;
/** Nível M, por versão (índice 0 = versão 1). */
const ECC_PER_BLOCK = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26];
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16];
/** Bits do nível M na informação de formato. */
const FORMAT_LEVEL_M = 0;

const bit = (value: number, index: number) => ((value >>> index) & 1) !== 0;

/** Módulos disponíveis para dados e correção (sem os padrões fixos). */
function rawModules(version: number): number {
  let result = (16 * version + 128) * version + 64;
  if (version >= 2) {
    const align = Math.floor(version / 7) + 2;
    result -= (25 * align - 10) * align - 55;
    if (version >= 7) result -= 36;
  }
  return result;
}
const totalCodewords = (version: number) => Math.floor(rawModules(version) / 8);
const dataCodewords = (version: number) => totalCodewords(version) - ECC_PER_BLOCK[version - 1]! * BLOCKS[version - 1]!;
const lengthBits = (version: number) => (version < 10 ? 8 : 16);

/** Produto em GF(2^8), polinômio 0x11D. */
function multiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function divisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = multiply(result[j]!, root);
      if (j + 1 < degree) result[j]! ^= result[j + 1]!;
    }
    root = multiply(root, 2);
  }
  return result;
}

function remainder(data: readonly number[], generator: readonly number[]): number[] {
  const result = new Array<number>(generator.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ result.shift()!;
    result.push(0);
    generator.forEach((coefficient, i) => {
      result[i]! ^= multiply(coefficient, factor);
    });
  }
  return result;
}

function encodeData(bytes: Uint8Array, version: number): number[] {
  const bits: number[] = [];
  const push = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
  };
  push(0b0100, 4); // modo byte
  push(bytes.length, lengthBits(version));
  for (const byte of bytes) push(byte, 8);
  const capacity = dataCodewords(version) * 8;
  push(0, Math.min(4, capacity - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) push(pad, 8);
  return Array.from({ length: bits.length / 8 }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce((byte, b) => (byte << 1) | b, 0));
}

/** Divide em blocos, calcula a correção de cada um e intercala. */
function interleave(data: readonly number[], version: number): number[] {
  const [blocks, ecc, raw] = [BLOCKS[version - 1]!, ECC_PER_BLOCK[version - 1]!, totalCodewords(version)];
  const shortBlocks = blocks - (raw % blocks);
  const shortData = Math.floor(raw / blocks) - ecc;
  const generator = divisor(ecc);
  let offset = 0;
  const parts = Array.from({ length: blocks }, (_, i) => {
    const chunk = data.slice(offset, (offset += shortData + (i < shortBlocks ? 0 : 1)));
    return { chunk, check: remainder(chunk, generator) };
  });
  const result: number[] = [];
  for (let i = 0; i <= shortData; i++) for (const { chunk } of parts) if (i < chunk.length) result.push(chunk[i]!);
  for (let i = 0; i < ecc; i++) for (const { check } of parts) result.push(check[i]!);
  return result;
}

function alignmentPositions(version: number, size: number): number[] {
  if (version === 1) return [];
  const count = Math.floor(version / 7) + 2;
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2;
  const positions = [6];
  for (let position = size - 7; positions.length < count; position -= step) positions.splice(1, 0, position);
  return positions;
}

const MASKS: ReadonlyArray<(x: number, y: number) => boolean> = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** Penalidade da norma para a escolha da máscara (quanto menor, mais fácil de ler). */
function penalty(modules: QrMatrix): number {
  const size = modules.length;
  let result = 0;
  const lines = [...modules, ...modules.map((_, x) => modules.map((row) => row[x]!))];
  for (const line of lines) {
    for (let start = 0, i = 1; i <= size; i++) {
      if (i < size && line[i] === line[start]) continue;
      if (i - start >= 5) result += i - start - 2;
      start = i;
    }
    // Sequência 1:1:3:1:1 (parecida com um localizador) com 4 módulos claros de um dos lados; fora da matriz é claro.
    for (let i = 0; i + 7 <= size; i++) {
      if (![true, false, true, true, true, false, true].every((dark, k) => line[i + k] === dark)) continue;
      const light = (from: number) => [0, 1, 2, 3].every((k) => !line[from + k]);
      if (light(i - 4)) result += 40;
      if (light(i + 7)) result += 40;
    }
  }
  let dark = 0;
  modules.forEach((row, y) =>
    row.forEach((module, x) => {
      if (module) dark++;
      if (x > 0 && y > 0 && module === row[x - 1] && module === modules[y - 1]![x] && module === modules[y - 1]![x - 1]) result += 3;
    }),
  );
  return result + Math.max(0, Math.ceil(Math.abs(dark * 20 - size * size * 10) / (size * size)) - 1) * 10;
}

/** Lança `RangeError` se o texto não cabe (mais de 666 bytes em UTF-8). */
export function createQrCode(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  let version = 1;
  while (4 + lengthBits(version) + bytes.length * 8 > dataCodewords(version) * 8) {
    if (++version > MAX_VERSION) throw new RangeError("Texto longo demais para o QR Code.");
  }
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, dark: boolean) => {
    modules[y]![x] = dark;
    fixed[y]![x] = true;
  };

  // Padrões fixos: sincronismo, localizadores (com a margem) e alinhamento.
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const [x, y, distance] = [cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy))];
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, distance !== 2 && distance !== 4);
      }
    }
  }
  const align = alignmentPositions(version, size);
  const last = align.length - 1;
  align.forEach((cx, i) =>
    align.forEach((cy, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }),
  );

  const drawFormat = (mask: number) => {
    const data = (FORMAT_LEVEL_M << 3) | mask;
    let rest = data;
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const bits = ((data << 10) | rest) ^ 0x5412;
    for (let i = 0; i <= 5; i++) set(8, i, bit(bits, i));
    set(8, 7, bit(bits, 6));
    set(8, 8, bit(bits, 7));
    set(7, 8, bit(bits, 8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(bits, i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(bits, i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(bits, i));
    set(8, size - 8, true);
  };
  drawFormat(0); // reserva a área antes dos dados

  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)];
      set(a, b, bit(bits, i));
      set(b, a, bit(bits, i));
    }
  }

  // Dados em zigue-zague, duas colunas por vez, da direita para a esquerda.
  const codewords = interleave(encodeData(bytes, version), version);
  let index = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vertical = 0; vertical < size; vertical++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vertical : vertical;
        if (!fixed[y]![x] && index < codewords.length * 8) {
          modules[y]![x] = bit(codewords[index >>> 3]!, 7 - (index & 7));
          index++;
        }
      }
    }
  }

  const applyMask = (mask: number) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y]![x] && MASKS[mask]!(x, y)) modules[y]![x] = !modules[y]![x];
  };
  let best = 0;
  let lowest = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    applyMask(mask);
    drawFormat(mask);
    const score = penalty(modules);
    if (score < lowest) [best, lowest] = [mask, score];
    applyMask(mask); // a máscara é um XOR: aplicar de novo desfaz
  }
  applyMask(best);
  drawFormat(best);
  return modules;
}

/** Caminho SVG (um quadrado de 1×1 por módulo escuro), com a margem clara exigida de 4 módulos. */
export function qrCodePath(matrix: QrMatrix, margin = 4): { path: string; size: number } {
  const path = matrix.flatMap((row, y) => row.flatMap((dark, x) => (dark ? [`M${x + margin},${y + margin}h1v1h-1z`] : []))).join("");
  return { path, size: matrix.length + margin * 2 };
}
