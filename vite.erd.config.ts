import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist-webview/erd",
    emptyOutDir: true,
    rollupOptions: {
      input: "src/webviews/erd/main.tsx",
      output: {
        entryFileNames: "erd.js",
        assetFileNames: "erd.[ext]",
      },
    },
  },
});
