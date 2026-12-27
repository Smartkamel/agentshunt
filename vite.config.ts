import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";

export default defineConfig({
  root: path.resolve(__dirname, "ui"),
  base: "/__shunt/",
  plugins: [react()],
  build: {
    outDir: path.resolve(__dirname, "dist/ui"),
    emptyOutDir: true,
    sourcemap: false,
    target: "es2022"
  },
  server: {
    port: 5173,
    proxy: {
      "/__shunt": {
        target: "http://127.0.0.1:4040",
        changeOrigin: true
      }
    }
  }
});
