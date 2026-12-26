import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import { haruspexSource, haruspexWasmAssets } from "../haruspex-source";

export default defineConfig(({ command }) => ({
  base: "./",
  plugins: [solid()],
  resolve: { dedupe: ["solid-js"], alias: command === "serve" ? haruspexSource : [] },
  server: {
    host: "127.0.0.1",
    port: 5174,
    strictPort: true,
  },
  build: { target: "esnext", outDir: "dist", emptyOutDir: true, assetsInclude: haruspexWasmAssets },
}));
