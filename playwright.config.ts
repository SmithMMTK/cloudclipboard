import { defineConfig, devices } from "@playwright/test";

const liveUrl = process.env.CLIPBOARD_LIVE_URL;

export default defineConfig({
  testDir: "./tests/browser",
  fullyParallel: false,
  workers: 1,
  reporter: "list",
  use: {
    baseURL: liveUrl || "http://127.0.0.1:8787",
    ...devices["Desktop Chrome"],
  },
  webServer: liveUrl
    ? undefined
    : {
        command: "npm run dev",
        url: "http://127.0.0.1:8787/health",
        reuseExistingServer: !process.env.CI,
        timeout: 120000,
      },
});
