import { defineConfig } from "vitest/config";

// Requests against the local stack (local/compose.yaml: Traefik, oauth2-proxy, a stub identity provider and one echo
// backend per service), which the global setup starts and its teardown removes. Needs a running Docker daemon. One
// file at a time: they share the stack and its rate limits.
export default defineConfig({
  test: {
    include: ["tests/e2e/**/*.test.ts"],
    globalSetup: ["tests/support/global-setup.ts"],
    testTimeout: 30_000,
    hookTimeout: 240_000,
    fileParallelism: false,
    reporters: ["default", "junit"],
    outputFile: { junit: "reports/junit-e2e.xml" },
  },
});
