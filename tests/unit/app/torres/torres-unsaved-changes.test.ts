import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InspectionCreateNoticeView } from "@/app/torres/torres-inspection-create-page";
import { InspectionConflictPanel, InspectionEditNoticeView } from "@/app/torres/torres-inspection-edit-page";
import { TorresUnsavedLossNotice, TorresUnsavedLossNoticeView } from "@/app/torres/torres-root";
import { confirmDiscard, dismissUnsavedLoss, hasUnsavedLoss, noteUnsavedLoss, registerDiscardGuard, subscribeUnsavedLoss } from "@/app/torres/torres-unsaved-changes";

/** P1.6.4.6 — perda sem confirmação: registro em memória e aviso (react-dom/server; o fluxo real no navegador). */

afterEach(() => dismissUnsavedLoss());

describe("registro da perda", () => {
  it("guarda só o fato; avisa quem acompanha; some ao dispensar", () => {
    const listener = vi.fn();
    const stop = subscribeUnsavedLoss(listener);
    expect(hasUnsavedLoss()).toBe(false);
    noteUnsavedLoss();
    expect(hasUnsavedLoss()).toBe(true);
    dismissUnsavedLoss();
    dismissUnsavedLoss(); // sem mudança, sem aviso
    expect(hasUnsavedLoss()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
    noteUnsavedLoss();
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("não usa o armazenamento do navegador nem o console", () => {
    const touched = vi.fn();
    const trap = new Proxy({}, { get: touched, set: touched as never });
    for (const name of ["localStorage", "sessionStorage", "indexedDB"]) vi.stubGlobal(name, trap);
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    noteUnsavedLoss();
    dismissUnsavedLoss();
    vi.unstubAllGlobals();
    expect(touched).not.toHaveBeenCalled();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    // O registro não recebe nada: só existe o fato.
    expect(noteUnsavedLoss.length).toBe(0);
  });

  it("a pergunta de descarte continua sendo a da tela aberta", async () => {
    const remove = registerDiscardGuard(async () => false);
    expect(await confirmDiscard()).toBe(false);
    remove();
    expect(await confirmDiscard()).toBe(true);
  });

  it("a proteção registra a perda só na desmontagem não confirmada, e nada além do fato", () => {
    const source = readFileSync(path.resolve(__dirname, "../../../../src/app/torres/torres-discard-guard.tsx"), "utf8");
    expect(source).toMatch(/if \(armed\.current && !released\.current && !exiting\.current\) noteUnsavedLoss\(\);/);
    expect(source).toMatch(/if \(proceed\) exiting\.current = true;/);
    expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB/);
  });
});

describe("aviso", () => {
  it("genérico: sem dado da tela, da vistoria, da empresa ou da conta; dispensável", () => {
    const onDismiss = vi.fn();
    const markup = renderToStaticMarkup(createElement(TorresUnsavedLossNoticeView, { onDismiss }));
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("O que não tinha sido salvo foi descartado e não fica guardado neste");
    expect(markup).toContain("Entendi</button>");
  });

  it("aparece só depois de uma perda", () => {
    expect(renderToStaticMarkup(createElement(TorresUnsavedLossNotice))).toBe("");
    noteUnsavedLoss();
    expect(renderToStaticMarkup(createElement(TorresUnsavedLossNotice))).toContain("A sessão terminou ou mudou");
  });

  it("verificar a sessão avisa antes que o que está na tela pode ser descartado (criação, edição e conflito)", () => {
    const hint = "Se a sessão tiver terminado, o que está nesta tela será descartado ao verificar.";
    const create = renderToStaticMarkup(createElement(InspectionCreateNoticeView, { notice: { kind: "error", message: "x", sessionEnded: true }, onCheckList: vi.fn(), onSession: vi.fn() }));
    const edit = renderToStaticMarkup(
      createElement(InspectionEditNoticeView, { notice: { status: "refused", message: "x", errors: {}, sessionEnded: true }, onOpenCurrent: vi.fn(), onSession: vi.fn() }),
    );
    const conflict = renderToStaticMarkup(
      createElement(InspectionConflictPanel, {
        state: { phase: "failed", message: "x", sessionEnded: true },
        typeNames: new Map(),
        onChoose: vi.fn(),
        onApply: vi.fn(),
        onRetry: vi.fn(),
        onOpenCurrent: vi.fn(),
        onSession: vi.fn(),
      }),
    );
    for (const markup of [create, edit, conflict]) expect(markup).toMatch(new RegExp(`${hint}[\\s\\S]*Verificar minha sessão`));
    const notEnded = renderToStaticMarkup(createElement(InspectionCreateNoticeView, { notice: { kind: "error", message: "x", sessionEnded: false }, onCheckList: vi.fn(), onSession: vi.fn() }));
    expect(notEnded).not.toContain(hint);
  });
});
