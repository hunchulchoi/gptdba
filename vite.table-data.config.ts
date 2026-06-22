import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: "dist-webview/table-data",
    emptyOutDir: true,
    rollupOptions: {
      input: "src/webviews/tableDataGrid/main.tsx",
      output: {
        entryFileNames: "table-data.js",
        assetFileNames: "table-data.[ext]",
      },
    },
  },
});
