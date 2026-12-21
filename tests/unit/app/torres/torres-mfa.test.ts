import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTorresAuthRuntime, TorresAuthProvider, type TorresAuthRuntime } from "@/app/torres";
import { TorresAppSessionProviders } from "@/app/torres/torres-app-session";
import { describeLoginError, describeMfaLoginError } from "@/app/torres/torres-forms";
import { TorresLoginPage } from "@/app/torres/torres-login-page";
import { attemptElevation, toMfaProof } from "@/app/torres/torres-mfa";
import { TorresMfaChallengeEndedError, type TorresAuthPort } from "@/core/auth/torres";
import { TorresApiError, type TorresApiErrorKind } from "@/infra/torres-api";

/**
 * P1.5.3.6 — telas e regras locais do segundo fator. O fluxo com o servidor está em
 * tests/integration/torres-mfa.test.ts.
 */

const runtimes: TorresAuthRuntime[] = [];
afterEach(() => {
  while (runtimes.length) runtimes.pop()!.dispose();
});
const apiError = (kind: TorresApiErrorKind, code = "TESTE", message = "detalhe interno") => new TorresApiError({ kind, status: null, code, message, path: "/x" });

describe("toMfaProof", () => {
  it("autenticador: 6 dígitos, com ou sem espaço; recuperação: 12 símbolos, com ou sem hífen", () => {
    expect(toMfaProof("totp", " 123 456 ")).toEqual({ type: "totp", code: "123456" });
    expect(toMfaProof("recovery_code", "abcd-2345 WXYZ")).toEqual({ type: "recovery_code", code: "abcd2345WXYZ" });
  });

  it.each([
    ["totp", ""],
    ["totp", "12345"],
    ["totp", "1234567"],
    ["totp", "12345a"],
    ["totp", "abcd-2345-wxyz"],
    ["recovery_code", "123456"],
    ["recovery_code", "abcd-2345-wxy!"],
  ] as const)("%s %j: não é enviado (não gasta tentativa)", (type, text) => {
    expect(toMfaProof(type, text)).toBeNull();
  });
});

describe("mensagens", () => {
  it("login: desafio encerrado e recusas com mensagem própria, sem texto técnico", () => {
    expect(describeMfaLoginError(new TorresMfaChallengeEndedError("expired"))).toMatch(/prazo .* terminou/);
    expect(describeMfaLoginError(new TorresMfaChallengeEndedError("too_many_attempts"))).toMatch(/Limite de tentativas/);
    expect(describeMfaLoginError(apiError("unauthorized"))).toMatch(/Código inválido/);
    expect(describeMfaLoginError(apiError("aborted"))).toBeNull();
    expect(describeMfaLoginError(apiError("unavailable"))).toBe(describeLoginError(apiError("unavailable")));
    for (const kind of ["validation", "server", "network", "forbidden"] as const) expect(describeMfaLoginError(apiError(kind))).not.toContain("detalhe interno");
  });

  it("elevação: sessão perdida não é código errado; recusa por outro motivo não diz que o código é inválido", async () => {
    const attempt = (error: unknown) => attemptElevation(() => Promise.reject(error), { type: "totp", code: "123456" });
    expect(await attempt(apiError("unauthorized"))).toEqual({ status: "session_lost" });
    expect(await attempt(apiError("session_changed"))).toEqual({ status: "session_lost" });
    expect(await attempt(apiError("forbidden", "MFA_INVALID"))).toMatchObject({ message: expect.stringMatching(/Código inválido/) });
    expect(await attempt(apiError("forbidden", "FORBIDDEN"))).toMatchObject({ message: expect.not.stringMatching(/Código inválido|detalhe/) });
  });
});

describe("tela de login (react-dom/server)", () => {
  async function render(withMfa: boolean) {
    const port = {
      getSession: vi.fn(async () => ({ authenticated: false as const })),
      login: vi.fn(async () => ({ authenticated: false as const, mfaRequired: true as const, mfaExpiresAt: "2099-01-01T00:00:00.000Z" })),
    } as unknown as TorresAuthPort;
    const runtime = createTorresAuthRuntime({ api: port });
    runtimes.push(runtime);
    await runtime.controller.start();
    if (withMfa) await runtime.controller.login({ email: "conta@exemplo.test", password: "senha-secreta" });
    return renderToStaticMarkup(
      createElement(
        TorresAuthProvider,
        { runtime },
        createElement(MemoryRouter, null, createElement(TorresAppSessionProviders, { current: null, children: createElement(TorresLoginPage) })),
      ),
    );
  }

  it("sem desafio: e-mail e senha", async () => {
    const markup = await render(false);
    expect(markup).toContain('data-testid="login-form"');
    expect(markup).not.toContain("one-time-code");
  });

  it("com desafio: só o código, com alternativa de recuperação e volta ao login; nada da conta aparece", async () => {
    const markup = await render(true);
    expect(markup).not.toContain('data-testid="login-form"');
    const id = /<label[^>]*for="([^"]+)"[^>]*>Código do autenticador/.exec(markup)![1]!;
    expect(markup).toContain(`id="${id}"`);
    expect(markup).toContain('autoComplete="one-time-code"');
    expect(markup).toContain("Usar um código de recuperação");
    expect(markup).toContain("Voltar ao login");
    expect(markup).not.toMatch(/conta@exemplo\.test|senha-secreta/);
  });
});
