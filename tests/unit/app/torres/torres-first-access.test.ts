import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import {
  beginEnrollment,
  completeEnrollment,
  expireEnrollment,
  ENROLLMENT_MAX_MS,
  failConfirmation,
  FIRST_ACCESS_INITIAL,
  firstAccessSchema,
  groupKey,
  type FirstAccessState,
} from "@/app/torres/torres-first-access";
import { CodesStep, EndedStep, EnrollStep, TorresFirstAccessPage } from "@/app/torres/torres-first-access-page";
import { describeMfaBootstrapStartError } from "@/app/torres/torres-forms";
import { TorresApiError, type TorresApiErrorKind, type TorresMfaEnrollment } from "@/infra/torres-api";
import { decodeQrCode } from "../../../helpers/decode-qr-code";

/** Primeiro acesso administrativo: transições e telas. O fluxo com o servidor está em tests/integration/torres-first-access.test.ts. */

const NOW = Date.UTC(2026, 11, 26, 12, 0, 0);
const KEY = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const URI = `otpauth://totp/Torres:admin%40exemplo.test?secret=${KEY}&issuer=Torres`;
const enrollment = (ms = ENROLLMENT_MAX_MS): TorresMfaEnrollment => ({ otpauthUri: URI, manualEntryKey: KEY, expiresAt: new Date(NOW + ms).toISOString(), maxAttempts: 5 });
const enrolling = () => beginEnrollment(enrollment(), NOW) as Extract<FirstAccessState, { step: "enroll" }>;
const apiError = (kind: TorresApiErrorKind, retryAfterSeconds?: number) =>
  new TorresApiError({ kind, status: null, code: "TESTE", message: "detalhe interno", path: "/x", ...(retryAfterSeconds ? { retryAfterSeconds } : {}) });
const markup = (element: ReactElement) => renderToStaticMarkup(createElement(MemoryRouter, null, element));

describe("dados da primeira etapa", () => {
  it("aceita o código com espaços em volta; recusa incompleto antes de falar com o servidor", () => {
    const base = { email: "admin@exemplo.test", password: "x" };
    expect(firstAccessSchema.parse({ ...base, bootstrapCode: `  ${"A".repeat(43)}\n` }).bootstrapCode).toBe("A".repeat(43));
    for (const bootstrapCode of ["", "A".repeat(42), "A".repeat(44), `${"A".repeat(42)}!`]) expect(firstAccessSchema.safeParse({ ...base, bootstrapCode }).success).toBe(false);
  });
});

describe("transições", () => {
  it("prazo: vale o do servidor; relógio do aparelho errado não encerra um cadastro válido", () => {
    expect(beginEnrollment(enrollment(90_000), NOW)).toMatchObject({ deadline: NOW + 90_000 });
    expect(beginEnrollment(enrollment(), NOW + 3_600_000)).toMatchObject({ deadline: NOW + 3_600_000 + ENROLLMENT_MAX_MS });
    expect(beginEnrollment(enrollment(), NOW - 3_600_000)).toMatchObject({ deadline: NOW - 3_600_000 + ENROLLMENT_MAX_MS });
  });

  it("expiração: o segredo sai do estado; as outras etapas não mudam", () => {
    const state = enrolling();
    expect(expireEnrollment(state, NOW + ENROLLMENT_MAX_MS - 1)).toBe(state);
    const ended = expireEnrollment(state, NOW + ENROLLMENT_MAX_MS);
    expect(ended).toEqual({ step: "ended", reason: "expired", uncertain: false });
    expect(JSON.stringify(ended)).not.toContain(KEY);
    const codes = completeEnrollment(["A"]);
    expect(expireEnrollment(codes, Infinity)).toBe(codes);
    expect(expireEnrollment(FIRST_ACCESS_INITIAL, Infinity)).toBe(FIRST_ACCESS_INITIAL);
  });

  it("código recusado: tenta de novo até a 5ª; depois acaba e o segredo sai do estado", () => {
    let state: FirstAccessState = enrolling();
    for (let i = 1; i < 5; i++) {
      state = failConfirmation(state, apiError("unauthorized"));
      expect(state).toMatchObject({ step: "enroll", attempts: i, uncertain: false, error: expect.stringMatching(/Código inválido/) });
    }
    state = failConfirmation(state, apiError("unauthorized"));
    expect(state).toEqual({ step: "ended", reason: "too_many_attempts", uncertain: false });
  });

  it("sem resposta do servidor: avisa que pode ter valido e não gasta tentativa; recusas conhecidas não", () => {
    for (const kind of ["network", "invalid_response", "server"] as const) expect(failConfirmation(enrolling(), apiError(kind))).toMatchObject({ attempts: 0, uncertain: true });
    for (const kind of ["rate_limited", "unavailable", "forbidden", "validation"] as const) expect(failConfirmation(enrolling(), apiError(kind))).toMatchObject({ attempts: 0, uncertain: false });
    // Prazo encerrado com a resposta a caminho: a dúvida continua na tela seguinte.
    expect(failConfirmation(expireEnrollment(enrolling(), Infinity), apiError("network"))).toMatchObject({ step: "ended", uncertain: true });
  });

  it("mensagens do início: uma só para qualquer recusa; espera quando há limite; nada técnico", () => {
    expect(describeMfaBootstrapStartError(apiError("unauthorized"))).toBe(
      "Não foi possível iniciar o primeiro acesso com os dados informados. Confira o e-mail, a senha e o código de autorização.",
    );
    expect(describeMfaBootstrapStartError(apiError("rate_limited", 91))).toContain("91 segundos");
    expect(describeMfaBootstrapStartError(apiError("aborted"))).toBeNull();
    for (const kind of ["validation", "server", "network", "forbidden", "unavailable"] as const) expect(describeMfaBootstrapStartError(apiError(kind))).not.toContain("detalhe");
  });
});

describe("telas (react-dom/server)", () => {
  it("etapa 1: três campos rotulados, vazios e sem requisição", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const router = createMemoryRouter([{ path: "/", element: createElement(TorresFirstAccessPage) }]);
    const html = renderToStaticMarkup(createElement(RouterProvider, { router }));
    router.dispose();
    vi.unstubAllGlobals();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(html).toContain('data-step="credentials"');
    for (const label of ["E-mail", "Senha", "Código de autorização"]) {
      const id = new RegExp(`<label[^>]*for="([^"]+)"[^>]*>${label}`).exec(html)![1]!;
      expect(html).toContain(`id="${id}"`);
    }
    expect(html).toContain("Voltar ao login");
    expect(html).not.toMatch(/<svg[^>]*role="img"/);
  });

  it("etapa 2: QR desenhado aqui com a URI do servidor, chave manual e campo do código; nenhum recurso externo", () => {
    const html = markup(createElement(EnrollStep, { state: enrolling(), onConfirm: async () => undefined }));
    const [, size, path] = /<svg role="img" aria-label="QR Code[^"]*" viewBox="0 0 (\d+) \1"[\s\S]*?<path d="([^"]+)"/.exec(html)!;
    const modules = Number(size) - 8;
    const dark = new Set([...path!.matchAll(/M(\d+),(\d+)h1v1h-1z/g)].map(([, x, y]) => `${Number(x) - 4},${Number(y) - 4}`));
    const matrix = Array.from({ length: modules }, (_, y) => Array.from({ length: modules }, (_, x) => dark.has(`${x},${y}`)));
    expect(decodeQrCode(matrix).text).toBe(URI);
    expect(html).toContain(groupKey(KEY));
    expect(html).toContain('autoComplete="one-time-code"');
    expect(html).not.toMatch(/https?:\/\/|<img|<iframe/);
  });

  it("etapa 2 com erro e com confirmação sem resposta: alerta e orientação", () => {
    const html = markup(createElement(EnrollStep, { state: { ...enrolling(), error: "Código inválido", uncertain: true }, onConfirm: async () => undefined }));
    expect(html).toMatch(/role="alert"[^>]*>Código inválido/);
    expect(html).toContain("tente entrar pelo login");
  });

  it.each([
    ["expired", "O prazo do cadastro terminou"],
    ["too_many_attempts", "Limite de tentativas atingido"],
  ] as const)("encerrado (%s): explica e permite recomeçar, sem segredo", (reason, title) => {
    const html = markup(createElement(EndedStep, { state: { step: "ended", reason, uncertain: false }, onRestart: () => undefined }));
    expect(html).toContain(title);
    expect(html).toContain("Recomeçar");
    expect(html).not.toMatch(/otpauth|<svg[^>]*role="img"/);
  });

  it("etapa 3: os 10 códigos, aviso de exibição única e conclusão bloqueada até a confirmação explícita", () => {
    const codes = Array.from({ length: 10 }, (_, i) => `ABCD-EFGH-000${i}`);
    const html = markup(createElement(CodesStep, { codes, onDone: () => undefined }));
    for (const code of codes) expect(html).toContain(`<li>${code}</li>`);
    expect(html).toContain("Eles não serão exibidos de novo");
    expect(html).toMatch(/<label[^>]*><input type="checkbox"[^>]*\/>Guardei os códigos/);
    expect(html).not.toMatch(/type="checkbox"[^>]*checked/);
    expect(html).toMatch(/<button(?=[^>]*disabled="")[^>]*>Concluir e ir para o login/);
  });

  it("chave manual em grupos de 4", () => {
    expect(groupKey("ABCDEFGHIJ")).toBe("ABCD EFGH IJ");
    expect(groupKey("ABCDEFGH")).toBe("ABCD EFGH");
  });
});
