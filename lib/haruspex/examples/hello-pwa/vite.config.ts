import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
import wasm from "vite-plugin-wasm";
// repo development only: delete this in your own app and import @freqhole/haruspex as usual.
import { haruspexSource, haruspexWasmAssets } from "../../ts/scripts/haruspex-source.js";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

export default defineConfig(({ command }) => ({
  base: "/",
  plugins: [wasm(), solid()],
  resolve: { dedupe: ["solid-js"], alias: command === "serve" ? haruspexSource : [] },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    fs: { allow: [repoRoot] },
  },
  build: { target: "esnext", outDir: "dist", emptyOutDir: true, assetsInclude: haruspexWasmAssets },
}));
