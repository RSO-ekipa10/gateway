import { defineConfig } from "vitest/config";

// The drift tests: Helm renders the chart and they compare its routes, middlewares and oauth2-proxy settings with the
// local stack's files (local/), and check what only the rendered chart shows (replicas and budgets per values file).
// Helm only, no Docker. The tests against the running stack are tests/e2e ("npm run test:e2e").
export default defineConfig({
  test: {
    include: ["tests/drift/**/*.test.ts"],
    testTimeout: 60_000,
    reporters: ["default", "junit"],
    outputFile: { junit: "reports/junit.xml" },
  },
});
