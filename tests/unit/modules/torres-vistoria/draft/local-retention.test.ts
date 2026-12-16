import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { TorresLocalWorkNoticeView } from "@/app/torres/torres-local-work-notice";
import { workNeedingAttention } from "@/app/torres/torres-local-work";
import type { TorresLocalWork } from "@/app/torres/torres-local-data";
import { TorresAuthContext } from "@/app/torres/torres-auth-context";
import { retentionOf } from "@/modules/torres-vistoria/draft/lib/local-retention";

/** 90 dias desde a última atividade, aviso a partir do 75º; o prazo nunca apaga sozinho. */

const NOW = new Date("2026-12-16T12:00:00.000Z");
const DAY = 86_400_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
const work = (tenantId: string, ms: number): TorresLocalWork => ({ tenantId, updates: 2, photos: 1, drafts: 0, lastActivityAt: ago(ms) });

describe("prazo", () => {
  it.each([
    ["hoje", 0, "active"],
    ["74 dias e 23 h", 75 * DAY - 3_600_000, "active"],
    ["75 dias", 75 * DAY, "expiring"],
    ["89 dias e 23 h", 90 * DAY - 3_600_000, "expiring"],
    ["90 dias", 90 * DAY, "overdue"],
    ["um ano", 365 * DAY, "overdue"],
  ])("%s → %s", (_label, ms, status) => {
    const retention = retentionOf(ago(ms as number), NOW);
    expect(retention.status).toBe(status);
    expect(retention.deadline!.getTime() - retention.lastActivityAt!.getTime()).toBe(90 * DAY);
  });

  it("sem data legível nunca vence; data no futuro (relógio alterado) vale como recente", () => {
    for (const value of [null, "", "ontem"]) expect(retentionOf(value, NOW)).toEqual({ status: "unknown", lastActivityAt: null, deadline: null });
    expect(retentionOf(ago(-30 * DAY), NOW).status).toBe("active");
  });
});

describe("aviso", () => {
  const render = (items: TorresLocalWork[]) =>
    renderToStaticMarkup(
      createElement(
        TorresAuthContext.Provider,
        { value: { listTenants: vi.fn(async () => []) } as never },
        createElement(TorresLocalWorkNoticeView, { work: items, tenantId: "x", companyName: "Empresa Alfa", onDiscard: async () => undefined, now: NOW }),
      ),
    );

  it("dentro do prazo não aparece; a vencer mostra última atividade e prazo, sem oferecer descarte", () => {
    expect(render([work("x", 10 * DAY)])).toBe("");
    const html = render([work("x", 80 * DAY)]);
    expect(html).toContain("Empresa Alfa");
    expect(html).toContain("2 vistorias alteradas e 1 foto");
    expect(html).toContain("27/09/2026");
    expect(html).toContain("o prazo termina em 26/12/2026");
    expect(html).toContain("Nada é apagado sem a sua confirmação");
    expect(html).not.toContain("Descartar");
  });

  it("vencido: descarte só na empresa aberta; na outra, é preciso entrar nela", () => {
    const here = render([work("x", 100 * DAY)]);
    expect(here).toContain("terminou em");
    expect(here).toContain("Descartar…");
    const other = render([work("y", 100 * DAY)]);
    expect(other).not.toContain("Descartar");
    expect(other).toContain("Entre nessa empresa para decidir");
  });

  it("só entram na lista os que precisam de atenção", () => {
    expect(workNeedingAttention([work("a", 1 * DAY), work("b", 76 * DAY), work("c", 91 * DAY), { ...work("d", 0), lastActivityAt: null }], NOW).map(({ item, status }) => [item.tenantId, status])).toEqual([
      ["b", "expiring"],
      ["c", "overdue"],
    ]);
  });
});
