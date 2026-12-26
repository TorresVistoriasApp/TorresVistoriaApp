import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderTorresConsultaAuthEmail } from "../../supabase/functions/send-email/email-template";

const FUNCTION_PATH = path.resolve(
  process.cwd(),
  "supabase/functions/send-email/index.ts",
);

function readFileSafe(p: string): string {
  return readFileSync(p, "utf8");
}

describe("send-email hook contract (Fase 5)", () => {
  const src = readFileSafe(FUNCTION_PATH);

  it("usa RESEND para enviar emails", () => {
    expect(src).toContain("import { Resend } from \"npm:resend@^6\"");
    expect(src).toContain("resend.emails.send");
  });

  it("suporta signup e recovery", () => {
    expect(src).toContain("emailActionType === \"signup\"");
    expect(src).toContain("emailActionType === \"recovery\"");
  });

  it("tem títulos e CTAs em português", () => {
    expect(src).toContain("Confirme seu endereço de e-mail");
    expect(src).toContain("Confirmar e-mail");
    expect(src).toContain("Redefina sua senha");
    expect(src).toContain("Redefinir senha");
  });

  it("usa template de marca Torres Consulta", () => {
    const template = readFileSafe(
      path.resolve(process.cwd(), "supabase/functions/send-email/email-template.ts"),
    );
    expect(template).toContain("Torres Consulta");
    expect(template).toContain("#ea580c");
    expect(template).toContain("Consulta veicular para você");
    expect(template).toContain("renderBulletproofButton");
    expect(template).toContain("v:roundrect");
  });

  it("cabeçalho com a logo PNG da Torres Consulta, texto alternativo e arquivo existente no site", () => {
    const html = renderTorresConsultaAuthEmail({ title: "t", body: "b", ctaLabel: "c", ctaUrl: "https://exemplo.test" });
    const images = html.match(/<img\b[^>]*>/g) ?? [];
    expect(images).toHaveLength(1);
    expect(images[0]).toContain('alt="Torres Consulta"');
    const src = new URL(/src="([^"]+)"/.exec(images[0]!)![1]!);
    expect(src.origin).toBe("https://www.torresconsultas.com.br");
    expect(src.pathname).toMatch(/\/B-laranja-e-branco\/torres-consulta-horizontal\.png$/);
    expect(existsSync(path.join(process.cwd(), "public", src.pathname))).toBe(true);
  });

  it("botão e logo cabem em telas de 320px sem depender de media query", () => {
    const html = renderTorresConsultaAuthEmail({ title: "t", body: "b", ctaLabel: "c", ctaUrl: "https://exemplo.test" });
    // 320px menos as margens externas (2 × 16px) e as laterais da célula fora de media query (2 × 40px).
    const available = 320 - 2 * 16 - 2 * 40;
    const button = /<a\b[^>]*class="cta-link"[^>]*style="([^"]*)"/.exec(html)![1]!;
    expect(button).toContain("box-sizing:border-box");
    expect(Number(/min-width:(\d+)px/.exec(button)![1])).toBeLessThanOrEqual(available);
    expect(/<img\b[^>]*style="([^"]*)"/.exec(html)![1]).toContain("width:100%;max-width:240px;");
  });

  it("monta confirmation URL via /auth/v1/verify com token e redirect_to", () => {
    expect(src).toContain("new URL(\"/auth/v1/verify\", supabaseUrl)");
    expect(src).toContain("verifyBase.searchParams.set(\"token\", tokenHash)");
    expect(src).toContain("verifyBase.searchParams.set(\"type\", emailActionType)");
    expect(src).toContain("verifyBase.searchParams.set(\"redirect_to\", redirectTo)");
  });
});

