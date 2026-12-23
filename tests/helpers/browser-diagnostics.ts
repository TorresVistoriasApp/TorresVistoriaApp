import type { Page, Request, Response } from "playwright";

/**
 * Diagnóstico de testes no Chrome (P1.7.4b): quando uma espera falha, o erro passa a dizer o que a tela mostrava e o
 * que aconteceu na rede, em vez de só "timeout". Não muda nenhuma expectativa: quem usa continua exigindo o mesmo valor.
 *
 * - Trilha (as últimas entradas): etapa do fluxo, cada pedido à API (com a sessão DECLARADA no `X-Torres-Session` como
 *   rótulo S1, S2…, nunca o id), cada resposta (status e, em erro JSON, o `error.code`), pedidos que falharam, cookie de
 *   sessão renovado (sem o valor), console `error`/`warning` e `pageerror`.
 * - Relatório: motivo, etapa atual, endereço, cards de indicador (título, valor, se está carregando), alertas visíveis,
 *   marcadores de carregamento e de erro (`data-testid` terminado em `-error`) e o texto do `<main>`.
 * Nada de cookie, token, senha ou id de sessão vai para o relatório.
 */

export interface PageDiagnostics {
  /** Marca a etapa do fluxo (aparece na trilha e no relatório). */
  step(name: string): void;
  /** Texto do diagnóstico, para a mensagem de erro do teste. */
  report(reason: string): Promise<string>;
}

const TRAIL_LIMIT = 400;
const REPORT_TRAIL = 80;

export function watchPage(page: Page, options: { apiPrefix: string }): PageDiagnostics {
  const started = Date.now();
  const trail: string[] = [];
  const sessions = new Map<string, string>();
  let current = "início";
  const push = (line: string) => {
    trail.push(`${String(Date.now() - started).padStart(6)}ms [${current}] ${line}`);
    if (trail.length > TRAIL_LIMIT) trail.splice(0, trail.length - TRAIL_LIMIT);
  };
  const label = (value: string | undefined) => {
    if (!value) return "sem sessão declarada";
    if (!sessions.has(value)) sessions.set(value, `S${sessions.size + 1}`);
    return `sessão ${sessions.get(value)}`;
  };
  const apiPath = (url: string) => {
    const parsed = new URL(url);
    return parsed.pathname.startsWith(options.apiPrefix) ? `${parsed.pathname}${parsed.search}` : null;
  };

  page.on("request", (request: Request) => {
    const path = apiPath(request.url());
    if (path) push(`→ ${request.method()} ${path} (${label(request.headers()["x-torres-session"])})`);
  });
  page.on("response", (response: Response) => {
    const path = apiPath(response.url());
    if (!path) return;
    void (async () => {
      const headers = await response.allHeaders().catch(() => ({}) as Record<string, string>);
      const rotated = /torres_vistoria_sid=/.test(headers["set-cookie"] ?? "") ? " [cookie de sessão renovado]" : "";
      let code = "";
      if (response.status() >= 400 && /json/.test(headers["content-type"] ?? "")) {
        const body = (await response.json().catch(() => null)) as { error?: { code?: unknown } } | null;
        if (typeof body?.error?.code === "string") code = ` ${body.error.code}`;
      }
      push(`← ${response.status()}${code} ${response.request().method()} ${path}${rotated}`);
    })();
  });
  page.on("requestfailed", (request: Request) => {
    const path = apiPath(request.url());
    if (path) push(`✗ ${request.method()} ${path}: ${request.failure()?.errorText ?? "falhou"}`);
  });
  page.on("console", (message) => {
    if (["error", "warning"].includes(message.type())) push(`console.${message.type()}: ${message.text().slice(0, 300)}`);
  });
  page.on("pageerror", (error) => push(`pageerror: ${error.message.slice(0, 300)}`));
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) push(`navegou: ${new URL(frame.url()).pathname}`);
  });

  return {
    step(name) {
      current = name;
      push(`=== etapa: ${name}`);
    },
    async report(reason) {
      const screen = await page
        .evaluate(() => {
          const main = document.querySelector("main");
          const visible = (node: Element) => {
            const box = (node as HTMLElement).getBoundingClientRect();
            return box.width > 0 && box.height > 0 && getComputedStyle(node).visibility !== "hidden";
          };
          const cards = [...document.querySelectorAll("main p.ui-microlabel")].map((label) => {
            const value = label.nextElementSibling;
            const kind = value?.classList.contains("ui-metric") ? "valor" : value ? `outro elemento <${value.tagName.toLowerCase()} class="${value.className}">` : "sem elemento";
            return `${label.textContent} → ${kind}: ${JSON.stringify(value?.textContent ?? null)}`;
          });
          const alerts = [...document.querySelectorAll('[role="alert"]')].filter(visible).map((node) => node.textContent?.trim() ?? "");
          const errors = [...document.querySelectorAll('[data-testid$="-error"]')].map((node) => `${node.getAttribute("data-testid")}: ${node.textContent?.trim() ?? ""}`);
          const loading = {
            graficosCarregando: [...document.querySelectorAll("main *")].filter((node) => node.childElementCount === 0 && node.textContent?.trim() === "Carregando gráfico...").length,
            statusVisiveis: [...document.querySelectorAll('[role="status"]')].filter(visible).map((node) => node.textContent?.trim() ?? ""),
            esqueletos: document.querySelectorAll('main [aria-hidden="true"].bg-muted').length,
          };
          return { hasMain: Boolean(main), text: main?.innerText ?? document.body?.innerText ?? "", cards, alerts, errors, loading };
        })
        .catch((error: unknown) => ({ hasMain: false, text: `(tela indisponível: ${String(error)})`, cards: [], alerts: [], errors: [], loading: null }));
      return [
        `DIAGNÓSTICO: ${reason}`,
        `etapa: ${current}`,
        `endereço: ${page.url()}`,
        `cards: ${screen.cards.length ? `\n  ${screen.cards.join("\n  ")}` : "nenhum"}`,
        `alertas visíveis: ${screen.alerts.length ? JSON.stringify(screen.alerts) : "nenhum"}`,
        `blocos com erro: ${screen.errors.length ? JSON.stringify(screen.errors) : "nenhum"}`,
        `carregamento: ${JSON.stringify(screen.loading)}`,
        `--- texto de ${screen.hasMain ? "<main>" : "<body> (sem <main>)"} ---`,
        screen.text.slice(0, 4000),
        `--- trilha (últimas ${REPORT_TRAIL}) ---`,
        ...trail.slice(-REPORT_TRAIL),
      ].join("\n");
    },
  };
}
