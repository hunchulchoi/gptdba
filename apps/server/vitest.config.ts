import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
    // The contract kits in @gptdba/core/testing are compiled to CJS and cannot import vitest; they use these globals.
    globals: true,
    // Database tests create and drop real schemas; give them room (remote stage DB, bulk inserts).
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
