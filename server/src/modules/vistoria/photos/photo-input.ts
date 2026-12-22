import { createHash } from "node:crypto";
import { z } from "zod";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { photoCategoryOf } from "./photo-catalog.ts";

/**
 * Entrada das fotos da vistoria (P1.6.7).
 *
 * O envio é JSON (`{ category, mimeType, data }`, com `data` em base64): o CSRF do backend exige
 * `Content-Type: application/json` em toda escrita, e a regra continua sem exceção. A foto chega já preparada
 * pelo frontend (src/shared/lib/compress-image.ts: WebP recodificado, sem EXIF, até 1920 px e 2 MB); a API NÃO
 * confia nisso e confere tudo de novo:
 * - categoria do catálogo oficial (photo-catalog.ts);
 * - base64 canônico, tamanho de 1 byte a 2 MiB (o mesmo limite do frontend);
 * - CONTEÚDO: assinatura real de JPEG, PNG ou WebP, estrutura mínima íntegra e dimensões lidas do próprio arquivo;
 * - o tipo declarado precisa ser o detectado (nada de "image/png" com outro conteúdo).
 *
 * Empresa, vistoria, conta e nome do objeto NÃO existem aqui: vêm do TenantScope, do caminho e do servidor.
 * Mensagens citam só o campo e a regra, nunca o valor recebido.
 */

export const PHOTO_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type PhotoMimeType = (typeof PHOTO_MIME_TYPES)[number];
/** Igual a PHOTO_MAX_OUTPUT_BYTES do frontend (src/modules/torres-vistoria/domain/photos/photo-size.ts). */
export const PHOTO_MAX_BYTES = 2 * 1024 * 1024;
/** Base64 de PHOTO_MAX_BYTES (com preenchimento). */
export const PHOTO_MAX_BASE64_LENGTH = Math.ceil(PHOTO_MAX_BYTES / 3) * 4;
/** Lado máximo aceito (o frontend envia até 1920 px; folga para fotos já existentes de outras fontes). */
export const PHOTO_MAX_DIMENSION = 8192;
/** Fotos de uma vistoria, somadas todas as categorias (as complementares não têm limite próprio útil). */
export const PHOTO_INSPECTION_MAX = 200;

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const uploadSchema = z
  .object({
    category: z.string().min(1).max(40).refine((value) => photoCategoryOf(value) !== undefined, { error: "Categoria fora do catálogo de fotos." }),
    mimeType: z.enum(PHOTO_MIME_TYPES),
    data: z.string().min(1).max(PHOTO_MAX_BASE64_LENGTH).regex(BASE64, { error: "Conteúdo deve estar em base64." }),
  })
  .strict();

export interface PhotoUploadInput {
  category: string;
  mimeType: PhotoMimeType;
  bytes: Buffer;
  width: number;
  height: number;
  /** SHA-256 do conteúdo, em hexadecimal. */
  sha256: string;
}

function validationError(issues: ReadonlyArray<{ path: PropertyKey[]; code: string; message: string }>): HttpError {
  return new HttpError(
    400,
    "VALIDATION_ERROR",
    "Requisição inválida.",
    issues.map((issue) => ({ location: "body", path: `/${issue.path.map(String).join("/")}`, rule: issue.code, message: issue.message })),
  );
}

export const photoTooLarge = () => new HttpError(413, "PHOTO_TOO_LARGE", `A foto passa de ${PHOTO_MAX_BYTES / (1024 * 1024)} MB.`);
export const photoInvalidContent = () =>
  new HttpError(422, "PHOTO_INVALID_CONTENT", "O arquivo não é uma imagem JPEG, PNG ou WebP válida, ou não corresponde ao tipo informado.");

/** Corpo do envio → foto validada (conteúdo conferido). */
export function parsePhotoUpload(body: unknown): PhotoUploadInput {
  const parsed = uploadSchema.safeParse(body);
  if (!parsed.success) throw validationError(parsed.error.issues);
  const bytes = Buffer.from(parsed.data.data, "base64");
  if (bytes.length === 0) throw photoInvalidContent();
  if (bytes.length > PHOTO_MAX_BYTES) throw photoTooLarge();
  const image = inspectImage(bytes);
  if (!image || image.mimeType !== parsed.data.mimeType) throw photoInvalidContent();
  return {
    category: parsed.data.category,
    mimeType: image.mimeType,
    bytes,
    width: image.width,
    height: image.height,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export interface ImageInfo {
  mimeType: PhotoMimeType;
  width: number;
  height: number;
}

const validSize = (width: number, height: number) =>
  Number.isInteger(width) && Number.isInteger(height) && width >= 1 && height >= 1 && width <= PHOTO_MAX_DIMENSION && height <= PHOTO_MAX_DIMENSION;

/** Tipo e dimensões pelo CONTEÚDO; `null` se não for JPEG, PNG ou WebP íntegro. Nunca lança. */
export function inspectImage(bytes: Buffer): ImageInfo | null {
  try {
    const info = inspectJpeg(bytes) ?? inspectPng(bytes) ?? inspectWebp(bytes);
    return info && validSize(info.width, info.height) ? info : null;
  } catch {
    return null;
  }
}

/** JPEG: SOI, segmentos até um SOF com as dimensões, e EOI no fim. */
function inspectJpeg(bytes: Buffer): ImageInfo | null {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  if (bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) return null;
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) {
      offset += 1; // preenchimento
      continue;
    }
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      offset += 2;
      continue;
    }
    const length = bytes.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > bytes.length) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (length < 7) return null;
      return { mimeType: "image/jpeg", height: bytes.readUInt16BE(offset + 5), width: bytes.readUInt16BE(offset + 7) };
    }
    if (marker === 0xda) return null; // dados da imagem antes de qualquer SOF
    offset += 2 + length;
  }
  return null;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** PNG: assinatura, IHDR logo depois, e IEND no fim. */
function inspectPng(bytes: Buffer): ImageInfo | null {
  if (bytes.length < 8 + 25 + 12 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR") return null;
  if (bytes.toString("latin1", bytes.length - 8, bytes.length - 4) !== "IEND") return null;
  return { mimeType: "image/png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** WebP: RIFF com o tamanho exato do arquivo, "WEBP" e um primeiro bloco VP8, VP8L ou VP8X. */
function inspectWebp(bytes: Buffer): ImageInfo | null {
  if (bytes.length < 30 || bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WEBP") return null;
  if (bytes.readUInt32LE(4) + 8 !== bytes.length) return null;
  const chunk = bytes.toString("latin1", 12, 16);
  if (chunk === "VP8 ") {
    // Quadro-chave: código de início 9D 01 2A, depois largura e altura (14 bits cada).
    if (bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return null;
    return { mimeType: "image/webp", width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === "VP8L") {
    if (bytes[20] !== 0x2f) return null;
    const bits = bytes.readUInt32LE(21);
    return { mimeType: "image/webp", width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  if (chunk === "VP8X") {
    return { mimeType: "image/webp", width: bytes.readUIntLE(24, 3) + 1, height: bytes.readUIntLE(27, 3) + 1 };
  }
  return null;
}
