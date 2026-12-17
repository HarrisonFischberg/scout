import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".",
  testMatch: /appstore\.capture\.ts/,
  fullyParallel: true,
  workers: 4,
  reporter: "list",
  timeout: 100_000,
  outputDir: "../../build/store-capture-tests",
  use: {
    browserName: "webkit",
    actionTimeout: 5000,
    locale: "en-US",
    colorScheme: "dark",
    timezoneId: "America/Denver",
    baseURL: "https://scout.example",
    screenshot: "only-on-failure",
    serviceWorkers: "block",
  },
});
