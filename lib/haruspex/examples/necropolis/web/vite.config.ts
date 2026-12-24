import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import wasm from "vite-plugin-wasm";

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));

export default defineConfig({
  base: "./",
  plugins: [wasm(), solid()],
  resolve: { dedupe: ["solid-js"] },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    fs: { allow: [repoRoot] },
  },
  build: { target: "esnext", outDir: "dist", emptyOutDir: true },
});
