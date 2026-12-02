import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: { "@": fileURLToPath(new URL(".", import.meta.url)) },
  },
  test: {
    coverage: {
      provider: "v8",
      include: ["lib/**/*.ts"],
      exclude: ["lib/**/*.test.ts", "lib/**/test/**", "lib/**/*.d.mts"],
      thresholds: { lines: 80, statements: 80, functions: 80, branches: 70 },
      reporter: ["text-summary", "text"],
    },
  },
});
