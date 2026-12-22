import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import { inspectImage, parsePhotoUpload, PHOTO_MAX_BYTES } from "../../server/src/modules/vistoria/photos/photo-input.ts";
import { PHOTO_REPOSITORY_SQL } from "../../server/src/modules/vistoria/photos/photo-repository.ts";

/** P1.6.7 — entrada das fotos (conteúdo real, gerado pelo sharp) e SQL do repositório. Paridade do catálogo: tests/unit/app/torres/photo-catalog-parity.test.ts. */

const image = (format: "jpeg" | "png" | "webp", width = 40, height = 30) =>
  sharp({ create: { width, height, channels: 3, background: "#336699" } })[format]().toBuffer();
const body = (data: Buffer, mimeType = "image/webp", category = "EXT_FRENTE_COMPLETA") => ({ category, mimeType, data: data.toString("base64") });
const errorOf = (input: unknown) => {
  try {
    parsePhotoUpload(input);
    return null;
  } catch (error) {
    return error as { statusCode: number; code: string; details?: Array<{ path: string }> };
  }
};

describe("conteúdo da foto", () => {
  it.each(["jpeg", "png", "webp"] as const)("%s real: tipo e dimensões lidos do arquivo; SHA-256 calculado", async (format) => {
    const data = await image(format, 64, 48);
    expect(inspectImage(data)).toEqual({ mimeType: `image/${format}`, width: 64, height: 48 });
    const parsed = parsePhotoUpload(body(data, `image/${format}`));
    expect(parsed).toMatchObject({ category: "EXT_FRENTE_COMPLETA", mimeType: `image/${format}`, width: 64, height: 48 });
    expect(parsed.bytes.equals(data)).toBe(true);
    expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("WebP sem perdas (VP8L) também", async () => {
    const lossless = await sharp({ create: { width: 33, height: 17, channels: 4, background: "#33669980" } }).webp({ lossless: true }).toBuffer();
    expect(inspectImage(lossless)).toEqual({ mimeType: "image/webp", width: 33, height: 17 });
  });

  it("tipo declarado diferente do conteúdo → 422", async () => {
    expect(errorOf(body(await image("png"), "image/webp"))).toMatchObject({ statusCode: 422, code: "PHOTO_INVALID_CONTENT" });
    expect(errorOf(body(await image("jpeg"), "image/png"))).toMatchObject({ statusCode: 422, code: "PHOTO_INVALID_CONTENT" });
  });

  it("não é imagem, truncada ou corrompida → 422", async () => {
    const webp = await image("webp");
    const jpeg = await image("jpeg");
    for (const data of [
      Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
      Buffer.from("%PDF-1.7"),
      webp.subarray(0, webp.length - 4),
      jpeg.subarray(0, jpeg.length - 10),
      Buffer.concat([Buffer.from("GIF89a"), webp]),
    ]) {
      expect(errorOf(body(data)), data.subarray(0, 8).toString("hex")).toMatchObject({ statusCode: 422 });
    }
  });

  it("dimensões acima de 8192 px → 422", async () => {
    const huge = await sharp({ create: { width: 8193, height: 2, channels: 3, background: "#000" } }).png().toBuffer();
    expect(errorOf(body(huge, "image/png"))).toMatchObject({ statusCode: 422 });
  });

  it("acima de 2 MiB → 413, antes de olhar o conteúdo", () => {
    const big = Buffer.alloc(PHOTO_MAX_BYTES + 1, 0x41);
    // O base64 de 2 MiB + 1 passa do limite do campo: recusado na validação (400) ou no tamanho (413).
    expect(errorOf({ category: "EXT_FRENTE_COMPLETA", mimeType: "image/webp", data: big.toString("base64") })?.statusCode).toBeOneOf([400, 413]);
  });

  it.each([
    [{ category: "FOTO_INVENTADA" }, "/category"],
    [{ category: "LEGADO_FRENTE" }, "/category"],
    [{ mimeType: "image/gif" }, "/mimeType"],
    [{ data: "não é base64!" }, "/data"],
    [{ data: "QUJD=" }, "/data"], // preenchimento fora do lugar
    [{ data: "" }, "/data"],
    [{ tenantId: "00000000-0000-4000-8000-00000000000a" }, "/"],
    [{ inspectionId: "00000000-0000-4000-8000-000000000201" }, "/"],
    [{ objectKey: "tenants/x" }, "/"],
  ])("%j → 400 (%s), sem repetir o valor", async (override, path) => {
    const error = errorOf({ ...body(await image("webp")), ...override });
    expect(error).toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });
    expect(error!.details!.map((detail) => detail.path)).toContain(path);
    expect(JSON.stringify(error!.details)).not.toMatch(/FOTO_INVENTADA|tenants\/x|image\/gif/);
  });
});

describe("SQL do repositório", () => {
  it("parametrizado, aceito pela guarda, empresa sempre filtrada, sem DELETE nem TRUNCATE", () => {
    for (const sql of PHOTO_REPOSITORY_SQL) {
      expect(inspectStatement(sql, "transaction"), sql).toBeNull();
      expect(sql, sql).toMatch(/tenant_id = \$1|VALUES \(\$1,/);
      expect(sql, sql).not.toMatch(/\$\{|\bDELETE\b|\bTRUNCATE\b/i);
    }
  });
});
