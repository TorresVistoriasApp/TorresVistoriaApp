import { describe, expect, it, vi } from "vitest";
import { createQrCode, qrCodePath } from "@/shared/lib/qr-code";
import { decodeQrCode } from "../../helpers/decode-qr-code";

describe("gerador local de QR Code", () => {
  const uri = "otpauth://totp/Torres%20Vistoria:admin%40exemplo.test?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Torres%20Vistoria&algorithm=SHA1&digits=6&period=30";

  it.each([["curto", "A"], ["URI do autenticador", uri], ["acentos", "Vistoria é aqui — ação"], ["vazio", ""]])("%s: um leitor independente lê o mesmo texto", (_label, text) => {
    expect(decodeQrCode(createQrCode(text)).text).toBe(text);
  });

  it("todas as versões suportadas (1 a 20), no maior tamanho de cada uma; além disso, recusa", () => {
    const versions = new Set<number>();
    const masks = new Set<number>();
    for (let length = 0; length <= 666; length++) {
      const text = Array.from({ length }, (_, i) => String.fromCharCode(33 + ((i * 7 + length) % 90))).join("");
      // Cada tamanho muda o preenchimento; o leitor confere a correção de erros de todos os blocos.
      if (length % 9 !== 0 && ![14, 26, 42, 62, 84, 106, 122, 152, 180, 213, 251, 287, 331, 362, 412, 450, 504, 560, 624, 666].includes(length)) continue;
      const decoded = decodeQrCode(createQrCode(text));
      expect(decoded.text, String(length)).toBe(text);
      versions.add(decoded.version);
      masks.add(decoded.mask);
    }
    expect([...versions].sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(masks.size).toBeGreaterThan(3);
    expect(() => createQrCode("x".repeat(667))).toThrow(RangeError);
  }, 30_000);

  it("um módulo de dados trocado é percebido pelo leitor (o teste não passa por acaso)", () => {
    const matrix = createQrCode(uri).map((row) => [...row]);
    matrix[matrix.length - 1]![matrix.length - 1] = !matrix[matrix.length - 1]![matrix.length - 1];
    expect(() => decodeQrCode(matrix)).toThrow("Correção de erros inválida.");
  });

  it("caminho SVG com margem de 4 módulos, sem o texto e sem rede", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const matrix = createQrCode(uri);
    const { path, size } = qrCodePath(matrix);
    expect(size).toBe(matrix.length + 8);
    expect(path.startsWith("M4,4h1v1h-1z")).toBe(true);
    expect(path).not.toContain("JBSWY");
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
