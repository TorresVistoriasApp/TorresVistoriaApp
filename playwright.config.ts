import { defineConfig, devices } from "@playwright/test";
import { buildPlaywrightStagingWebServer } from "./scripts/lib/playwright-staging-webserver.mjs";
import { loadPlaywrightStagingEnv } from "./tests/e2e/load-staging-playwright-env.mjs";

const PORT = Number(process.env.PLAYWRIGHT_PORT ?? 5174);
const baseURL = `http://127.0.0.1:${PORT}`;

/** Valida staging e aplica variáveis do arquivo (sem fallback para .env.local). */
const localEnv = loadPlaywrightStagingEnv();
for (const [key, value] of Object.entries(localEnv)) {
  process.env[key] = value;
}

export default defineConfig({
  testDir: "./tests/e2e",
  globalSetup: "./tests/e2e/global-setup.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: buildPlaywrightStagingWebServer({ port: PORT, localEnv }),
});
