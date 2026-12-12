import { defineConfig, devices } from "@playwright/test";

const PORT = process.env.E2E_PORT ?? "3100";
const BASE_URL = process.env.E2E_BASE_URL ?? `http://localhost:${PORT}`;

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  // CI は DEV の Azure SQL (Basic) を使うため応答が遅く、既定 (テスト 30 秒 / expect 5 秒) では
  // 時間切れになる。時間切れ後の後片付けで、処理中の出欠登録が削除済みイベントを参照して
  // FK エラーを起こす二次被害もあるため、CI のときだけ待ち時間を延ばす。
  timeout: process.env.CI ? 90_000 : 30_000,
  expect: { timeout: process.env.CI ? 15_000 : 5_000 },
  reporter: process.env.CI ? [["html", { open: "never" }], ["github"]] : "list",
  use: {
    baseURL: BASE_URL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      // iOS Safari エミュレーション (WebKit engine + iPhone 14 viewport/UA)
      // 過去に iOS Safari で発生した cookie/OAuth 問題のリグレッション検出にも有効
      name: "mobile-safari",
      use: { ...devices["iPhone 14"] },
    },
    {
      // Android Chrome エミュレーション (Pixel 7 viewport/UA)
      name: "mobile-chrome",
      use: { ...devices["Pixel 7"] },
    },
  ],
  webServer: process.env.E2E_BASE_URL
    ? undefined
    : {
        command: `next dev -p ${PORT}`,
        url: BASE_URL,
        reuseExistingServer: !process.env.CI,
        timeout: 120_000,
        env: {
          NODE_ENV: "development",
          NEXTAUTH_URL: BASE_URL,
        },
      },
});
