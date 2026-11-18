import { describe, expect, it } from "vitest";
import {
  buildPlaywrightStagingWebServer,
  playwrightStagingReuseExistingServer,
} from "../../../scripts/lib/playwright-staging-webserver.mjs";

describe("Playwright staging webServer policy", () => {
  it("nunca reutiliza servidor Vite preexistente", () => {
    expect(playwrightStagingReuseExistingServer()).toBe(false);
    const config = buildPlaywrightStagingWebServer({
      port: 5174,
      localEnv: { TORRES_STAGING_DEV: "1" },
    });
    expect(config.reuseExistingServer).toBe(false);
  });

  it("inicia via dev:staging na porta informada", () => {
    const config = buildPlaywrightStagingWebServer({
      port: 5199,
      localEnv: {},
    });
    expect(config.command).toContain("dev:staging");
    expect(config.command).toContain("5199");
    expect(config.url).toBe("http://127.0.0.1:5199");
  });
});
