import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import solid from "vite-plugin-solid";

function offlineShell(base: string): Plugin {
  return {
    name: "haruspex-offline-shell",
    generateBundle(_options, bundle) {
      const files = [
        ...new Set(["index.html", "manifest.webmanifest", "favicon.ico", "favicon-16.png",
          "favicon-32.png", "favicon-48.png", "apple-touch-icon.png", "icon-192.png",
          "icon-512.png", "icon-maskable-512.png", ...Object.keys(bundle)]),
      ];
      const urls = files.map((file) => `${base}${file}`);
      const prefix = `haruspex-shell:${base}:`;
      const cache = prefix + new Date().toISOString();
      let source = readFileSync(new URL("./sw.template.js", import.meta.url), "utf8");
      const values: Record<string, unknown> = {
        HARUSPEX_CACHE_VALUE: cache,
        HARUSPEX_PREFIX_VALUE: prefix,
        HARUSPEX_URLS_VALUE: urls,
        HARUSPEX_BASE_VALUE: base,
        HARUSPEX_INDEX_VALUE: `${base}index.html`,
      };
      source = source.replace(/\bHARUSPEX_[A-Z_]+_VALUE\b/g, (token) => {
        const value = values[token];
        if (value === undefined) throw new Error(`unknown service-worker template token: ${token}`);
        return JSON.stringify(value);
      });
      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source,
      });
    },
  };
}
const base = process.env.HARUSPEX_WWW_BASE ?? "/";
if (!base.startsWith("/") || !base.endsWith("/"))
  throw new Error("HARUSPEX_WWW_BASE must start and end with /");
export default defineConfig({
  root: fileURLToPath(new URL("./", import.meta.url)),
  base,
  plugins: [solid(), offlineShell(base)],
  resolve: { dedupe: ["solid-js"] },
  build: { outDir: "../dist-www", emptyOutDir: true },
  server: { host: "localhost", port: 4176, strictPort: true },
});
