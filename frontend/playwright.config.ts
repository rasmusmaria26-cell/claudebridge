import { defineConfig, devices } from "@playwright/test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const BACKEND_PORT = 8011;
const FRONTEND_PORT = 5174;

// Use the repo virtualenv when present (Windows and POSIX layouts), else whatever `python` is on PATH.
const venv = [join("..", ".venv", "Scripts", "python.exe"), join("..", ".venv", "bin", "python")].find(existsSync);
const python = venv ?? "python";

export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: `http://127.0.0.1:${FRONTEND_PORT}`,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: [
    {
      command: `"${python}" ../scripts/e2e_backend.py`,
      url: `http://127.0.0.1:${BACKEND_PORT}/api/v1/health`,
      timeout: 120_000,
      reuseExistingServer: false,
      env: { E2E_BACKEND_PORT: String(BACKEND_PORT) },
    },
    {
      command: `npx vite --port ${FRONTEND_PORT} --host 127.0.0.1 --strictPort --bypass-lock`,
      url: `http://127.0.0.1:${FRONTEND_PORT}`,
      timeout: 60_000,
      reuseExistingServer: false,
      env: { API_TARGET: `http://127.0.0.1:${BACKEND_PORT}` },
    },
  ],
});
