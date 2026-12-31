import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { defineConfig, type ConfigEnv, type Plugin, type UserConfig } from "vite";
import solid from "vite-plugin-solid";
import wasm from "vite-plugin-wasm";
// repo development only: delete this in your own app and import @freqhole/haruspex as usual.
import { haruspexSource, haruspexWasmAssets } from "../../../ts/scripts/haruspex-source.js";

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const castLinks = fileURLToPath(new URL("../.data/cast/links.json", import.meta.url));

// local development only: serves the links the cast host wrote, read fresh so a restarted cast is picked up.
const castLinksPlugin: Plugin = {
  name: "necropolis-cast-links",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use("/cast-links.json", (_request, response) => {
      readFile(castLinks).then(body => {
        response.setHeader("content-type", "application/json");
        response.setHeader("cache-control", "no-store");
        response.end(body);
      }, () => {
        response.statusCode = 404;
        response.end();
      });
    });
  },
};

export function necropolisFrontend({ command }: ConfigEnv): UserConfig {
  return {
    base: "./",
    plugins: [solid(), castLinksPlugin],
    resolve: { dedupe: ["solid-js"], alias: command === "serve" ? haruspexSource : [] },
    server: {
      host: "127.0.0.1",
      port: 5173,
      strictPort: true,
      fs: { allow: [repoRoot] },
    },
    build: { target: "esnext", outDir: "dist", emptyOutDir: true },
  };
}

export default defineConfig(env => {
  const config = necropolisFrontend(env);
  return {
    ...config,
    plugins: [wasm(), ...(config.plugins ?? [])],
    build: { ...config.build, assetsInclude: haruspexWasmAssets },
  };
});
