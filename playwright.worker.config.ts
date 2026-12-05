import { defineConfig, devices } from "@playwright/test";

// End-to-end tests of the API Worker (worker/) in local `wrangler dev`, with
// a fresh local D1/KV state per run. No Cloudflare account is needed.
const port = 8787;
export default defineConfig({
  testDir: "worker/e2e",
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    // WebAuthn and the OAuth issuer use this exact origin.
    baseURL: `http://localhost:${port}/`,
    locale: "de-CH",
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run worker:test-server",
    url: `http://localhost:${port}/health`,
    reuseExistingServer: false,
    timeout: 120_000,
  },
});
