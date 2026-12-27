import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createSocketServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { createInspectionsServer } from "./torres-inspections-server";

/**
 * Aplicativo REAL no Chrome: Vite em memória (`envDir` vazio: nenhum .env é lido) e servidor Torres REAL sobre
 * dados em memória. Sem PostgreSQL e sem rede externa. Exige o Google Chrome instalado.
 */

/** Porta livre, escolhida pelo sistema: a origem precisa ser conhecida antes de o servidor subir. */
async function freePort(): Promise<number> {
  const probe = createSocketServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

export interface TorresBrowserApp {
  server: Awaited<ReturnType<typeof createInspectionsServer>>;
  browser: Browser;
  origin: string;
  close(): Promise<void>;
}

export async function startTorresBrowserApp(options: Parameters<typeof createInspectionsServer>[1] = {}): Promise<TorresBrowserApp> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const server = await createInspectionsServer(origin, options);
  const dirs: string[] = [];
  let vite: ViteDevServer | undefined;
  let browser: Browser | undefined;
  const close = async () => {
    delete process.env.VITE_AUTH_PROVIDER;
    await browser?.close();
    await vite?.close();
    await server.app.close();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  };
  try {
    await server.app.listen({ host: "127.0.0.1", port: 0 });
    const target = `http://127.0.0.1:${(server.app.server.address() as AddressInfo).port}`;
    for (const name of ["env", "vite"]) dirs.push(mkdtempSync(path.join(tmpdir(), `torres-tela-${name}-`)));
    process.env.VITE_AUTH_PROVIDER = "torres";
    vite = await createServer({
      configFile: path.resolve(__dirname, "../../vite.config.ts"),
      root: path.resolve(__dirname, "../.."),
      envDir: dirs[0]!,
      cacheDir: dirs[1]!,
      logLevel: "error",
      server: { host: "127.0.0.1", port, strictPort: true, hmr: false, proxy: { "/api": { target, changeOrigin: false } } },
    });
    await vite.listen();
    browser = await chromium.launch({ channel: "chrome", headless: true });
    // Primeira carga: o Vite prepara as dependências fora do tempo dos testes.
    const warm = await browser.newPage();
    await warm.goto(`${origin}/login`, { timeout: 120_000 });
    await warm.locator("#email").first().waitFor({ state: "attached", timeout: 60_000 });
    await warm.close();
    return { server, browser, origin, close };
  } catch (error) {
    await close();
    throw error;
  }
}

/** Tudo o que a página deixou guardado no navegador, mais o histórico e o endereço. */
export const readBrowserStorage = (page: Page): Promise<string> =>
  page.evaluate(async () => {
    const names = (await indexedDB.databases()).map((database) => database.name!);
    const contents = await Promise.all(
      names.map(
        (name) =>
          new Promise<unknown>((resolve) => {
            const open = indexedDB.open(name);
            open.onsuccess = () => {
              const stores = [...open.result.objectStoreNames];
              if (stores.length === 0) return resolve([]);
              const all = stores.map((store) => open.result.transaction(store).objectStore(store).getAll());
              all.at(-1)!.onsuccess = () => resolve(all.map((request) => request.result as unknown));
            };
          }),
      ),
    );
    return JSON.stringify([{ ...localStorage }, { ...sessionStorage }, contents, history.state, location.href]);
  });

/** Preenche e envia o login na página aberta. */
export async function signIn(page: Page, email: string): Promise<void> {
  await page.locator("#email").filter({ visible: true }).waitFor({ timeout: 30_000 });
  const consent = page.getByRole("button", { name: /aceitar|entendi|recusar/i }).first();
  if (await consent.isVisible().catch(() => false)) await consent.click();
  await page.locator("#email").filter({ visible: true }).fill(email);
  await page.locator("#password").filter({ visible: true }).fill("frase simples");
  const terms = page.locator("form input[type=checkbox]").filter({ visible: true });
  if (!(await terms.isChecked())) await terms.check();
  await page.getByRole("button", { name: /Entrar no painel/ }).filter({ visible: true }).click();
}
