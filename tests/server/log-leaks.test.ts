import { describe, expect, it } from "vitest";
import { findLeakedValues } from "./support/log-leaks.ts";

/** Valores fictícios. A função testada é a mesma da asserção de sigilo da homologação do MFA. */
const TOTP = "123456";
const line = (fields: Record<string, unknown>) => `${JSON.stringify({ level: 30, ...fields })}\n`;
const detects = (logs: string, secret = TOTP) => findLeakedValues(logs, [secret]).length === 1;

describe("detector de valores sensíveis no log", () => {
  it.each([
    ["valor inteiro de um campo de texto", line({ valor: "123456" })],
    ["valor numérico", line({ valor: 123456 })],
    ["dentro de mensagem", line({ msg: "código: 123456." })],
    ["campo aninhado", line({ req: { corpo: ["123456"] } })],
    ["linha que não é JSON", "falha com 123456 na entrada\n"],
  ])("TOTP isolado é detectado: %s", (_, logs) => {
    expect(detects(logs)).toBe(true);
  });

  it.each(["codigo123456", "123456codigo", "totp=123456", "codigo_123456"])("TOTP junto de texto comum é detectado: %s", (msg) => {
    expect(detects(line({ msg }))).toBe(true);
  });

  it.each([
    "3f123456-9c1e-4b7a-8d2f-5e6a7b8c9d0e",
    "3f9a1c2e-9c1e-4b7a-8d2f-ab123456cdef",
    "3F123456-9C1E-4B7A-8D2F-5E6A7B8C9D0E",
  ])("TOTP dentro de UUID é ignorado: %s", (requestId) => {
    expect(detects(line({ requestId }))).toBe(false);
  });

  it("TOTP dentro de hash hexadecimal é ignorado", () => {
    expect(detects(line({ hash: `e3b0c44298fc1c14${"a123456b"}9afbf4c8996fb92427ae41e4649b934c` }))).toBe(false);
  });

  it.each([1791234567890, "91234560", "0123456", "1234567", "codigo1234567"])("TOTP dentro de número maior é ignorado: %s", (valor) => {
    expect(detects(line({ valor }))).toBe(false);
  });

  // LIMITAÇÃO CONHECIDA, não comportamento desejado: é um vazamento possível que o detector NÃO enxerga, porque o texto
  // é indistinguível de um identificador hexadecimal. Se isto passar a ser detectado, atualize a documentação da função.
  it.each(["abc123456", "123456fed", "cafe123456"])("LIMITAÇÃO: TOTP colado só a letras hexadecimais não é detectado: %s", (msg) => {
    expect(detects(line({ msg }))).toBe(false);
  });

  it("um TOTP isolado é detectado mesmo com identificadores que também o contêm", () => {
    expect(detects(line({ requestId: "3f123456-9c1e-4b7a-8d2f-5e6a7b8c9d0e", msg: "código 123456" }))).toBe(true);
  });

  it("pid e responseTimeMs só saem da busca quando são números", () => {
    expect(detects(line({ pid: 123456, responseTimeMs: 123456 }))).toBe(false);
    expect(detects(line({ pid: "123456" }))).toBe(true);
    expect(detects(line({ responseTimeMs: "123456" }))).toBe(true);
  });

  it("valor não numérico é buscado no log bruto, sem diferenciar maiúsculas", () => {
    expect(detects(line({ msg: "x=TOKEN-ficticio_Abc" }), "token-Ficticio_abc")).toBe(true);
    expect(detects(line({ msg: "nada aqui" }), "token-ficticio")).toBe(false);
  });

  it("devolve só os valores encontrados, sem repetir", () => {
    expect(findLeakedValues(line({ msg: "123456" }), ["123456", "123456", "654321"])).toEqual(["123456"]);
  });
});
