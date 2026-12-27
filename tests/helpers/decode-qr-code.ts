import type { QrMatrix } from "@/shared/lib/qr-code";

/**
 * Leitor de QR Code só para testes, escrito pela norma e sem nada em comum com o gerador (tabelas incluídas): nível M,
 * modo byte, versões 1 a 20. Lê a informação de formato, desfaz a máscara, desintercala, exige que a correção de erros
 * de CADA bloco esteja íntegra (síndromes nulas) e devolve o texto.
 */

/** Nível M: [codewords de correção por bloco, [blocos, codewords de dados], ...] (ISO/IEC 18004, tabela 9). */
const LEVEL_M: ReadonlyArray<readonly [number, ...ReadonlyArray<readonly [number, number]>]> = [
  [10, [1, 16]],
  [16, [1, 28]],
  [26, [1, 44]],
  [18, [2, 32]],
  [24, [2, 43]],
  [16, [4, 27]],
  [18, [4, 31]],
  [22, [2, 38], [2, 39]],
  [22, [3, 36], [2, 37]],
  [26, [4, 43], [1, 44]],
  [30, [1, 50], [4, 51]],
  [22, [6, 36], [2, 37]],
  [22, [8, 37], [1, 38]],
  [24, [4, 40], [5, 41]],
  [24, [5, 41], [5, 42]],
  [28, [7, 45], [3, 46]],
  [28, [10, 46], [1, 47]],
  [26, [9, 43], [4, 44]],
  [26, [3, 44], [11, 45]],
  [26, [3, 41], [13, 42]],
];
/** Centros dos padrões de alinhamento (anexo E). */
const ALIGNMENT: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
  [6, 30, 54],
  [6, 32, 58],
  [6, 34, 62],
  [6, 26, 46, 66],
  [6, 26, 48, 70],
  [6, 26, 50, 74],
  [6, 30, 54, 78],
  [6, 30, 56, 82],
  [6, 30, 58, 86],
  [6, 34, 62, 90],
];
/** Nível M, máscaras 0 a 7, já com o XOR (anexo C). */
const FORMAT_M = ["101010000010010", "101000100100101", "101111001111100", "101101101001011", "100010111111001", "100000011001110", "100111110010111", "100101010100000"];

const EXP: number[] = [];
const LOG: number[] = [];
for (let i = 0, value = 1; i < 255; i++) {
  EXP[i] = value;
  LOG[value] = i;
  value <<= 1;
  if (value > 255) value ^= 0x11d;
}

function masked(mask: number, row: number, column: number): boolean {
  const product = row * column;
  const tests = [
    (row + column) % 2,
    row % 2,
    column % 3,
    (row + column) % 3,
    (Math.floor(row / 2) + Math.floor(column / 3)) % 2,
    (product % 2) + (product % 3),
    ((product % 2) + (product % 3)) % 2,
    (((row + column) % 2) + (product % 3)) % 2,
  ];
  return tests[mask] === 0;
}

export function decodeQrCode(matrix: QrMatrix): { text: string; version: number; mask: number } {
  const size = matrix.length;
  const version = (size - 17) / 4;
  if (!Number.isInteger(version) || version < 1 || version > 20) throw new Error(`Tamanho inválido: ${size}.`);
  const at = (row: number, column: number) => (matrix[row]![column] ? "1" : "0");

  // Informação de formato, nas duas cópias.
  let first = "";
  for (const [row, column] of [[8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]] as const) first += at(row, column);
  let second = "";
  for (let i = 1; i <= 7; i++) second += at(size - i, 8);
  for (let i = 8; i >= 1; i--) second += at(8, size - i);
  if (first !== second) throw new Error("Cópias da informação de formato diferentes.");
  const mask = FORMAT_M.indexOf(first);
  if (mask < 0) throw new Error("Informação de formato inválida para o nível M.");
  if (at(size - 8, 8) !== "1") throw new Error("Módulo escuro ausente.");

  // Localizadores nos três cantos.
  const finder = ["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"];
  for (const [top, left] of [[0, 0], [0, size - 7], [size - 7, 0]] as const) {
    finder.forEach((line, i) => {
      if (line !== [0, 1, 2, 3, 4, 5, 6].map((j) => at(top + i, left + j)).join("")) throw new Error("Localizador inválido.");
    });
  }

  const centers = ALIGNMENT[version - 1]!;
  const end = centers.at(-1);
  const reserved = (row: number, column: number) => {
    if (row === 6 || column === 6) return true;
    if ((row < 9 && column < 9) || (row < 9 && column >= size - 8) || (row >= size - 8 && column < 9)) return true;
    if (version >= 7 && ((row < 6 && column >= size - 11) || (column < 6 && row >= size - 11))) return true;
    return centers.some((r) =>
      centers.some((c) => !((r === 6 && c === 6) || (r === 6 && c === end) || (r === end && c === 6)) && Math.abs(row - r) <= 2 && Math.abs(column - c) <= 2),
    );
  };

  let bits = "";
  let up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let i = 0; i < size; i++) {
      const row = up ? size - 1 - i : i;
      for (const column of [right, right - 1]) {
        if (!reserved(row, column)) bits += matrix[row]![column] !== masked(mask, row, column) ? "1" : "0";
      }
    }
    up = !up;
  }

  const [ecc, ...groups] = LEVEL_M[version - 1]!;
  const lengths = groups.flatMap(([count, data]) => new Array<number>(count).fill(data));
  const total = lengths.reduce((sum, data) => sum + data + ecc, 0);
  const stream = Array.from({ length: total }, (_, i) => Number.parseInt(bits.slice(i * 8, i * 8 + 8), 2));
  const blocks: number[][] = lengths.map(() => []);
  let next = 0;
  for (let i = 0; i < Math.max(...lengths); i++) lengths.forEach((data, block) => void (i < data && blocks[block]!.push(stream[next++]!)));
  for (let i = 0; i < ecc; i++) for (const block of blocks) block.push(stream[next++]!);
  for (const block of blocks) {
    for (let power = 0; power < ecc; power++) {
      let syndrome = 0;
      for (const value of block) syndrome = (syndrome === 0 ? 0 : EXP[(LOG[syndrome]! + power) % 255]!) ^ value;
      if (syndrome !== 0) throw new Error("Correção de erros inválida.");
    }
  }

  const data = blocks.flatMap((block, i) => block.slice(0, lengths[i])).map((value) => value.toString(2).padStart(8, "0")).join("");
  if (!data.startsWith("0100")) throw new Error("Modo diferente de byte.");
  const width = version < 10 ? 8 : 16;
  const length = Number.parseInt(data.slice(4, 4 + width), 2);
  const bytes = Uint8Array.from({ length }, (_, i) => Number.parseInt(data.slice(4 + width + i * 8, 12 + width + i * 8), 2));
  return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes), version, mask };
}
