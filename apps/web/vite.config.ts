import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      // GPTDBA_API_TARGET: the E2E suite points `vite preview` (which reuses this proxy) at its own server.
      "/api": process.env.GPTDBA_API_TARGET ?? "http://localhost:8787",
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.{ts,tsx}"],
    setupFiles: ["test/setup.ts"],
  },
});
