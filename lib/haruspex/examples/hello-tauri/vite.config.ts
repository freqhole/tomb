import { defineConfig } from "vite";
import solid from "vite-plugin-solid";
// repo development only: delete this in your own app and import @freqhole/haruspex as usual.
import { haruspexSource } from "../../ts/scripts/haruspex-source.js";

export default defineConfig(({ command }) => ({
  base: "./",
  plugins: [solid()],
  resolve: { dedupe: ["solid-js"], alias: command === "serve" ? haruspexSource : [] },
  server: {
    host: "127.0.0.1",
    port: 5174,
    strictPort: true,
  },
  build: { target: "esnext", outDir: "dist", emptyOutDir: true },
}));
