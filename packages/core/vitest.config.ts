import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // The contract kits in src/testing are compiled to CJS and cannot import vitest; they use these globals.
    globals: true,
  },
});
