/**
 * Política do webServer do Playwright em fluxo de staging.
 * Nunca reutiliza servidor Vite preexistente — evita backend desconhecido na mesma porta.
 */

/**
 * @param {{ port: number, localEnv: Record<string, string> }} options
 */
export function buildPlaywrightStagingWebServer({ port, localEnv }) {
  const host = "127.0.0.1";
  return {
    command: `npm run dev:staging -- --host ${host} --port ${port}`,
    url: `http://${host}:${port}`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: localEnv,
  };
}

/** @returns {false} */
export function playwrightStagingReuseExistingServer() {
  return false;
}
