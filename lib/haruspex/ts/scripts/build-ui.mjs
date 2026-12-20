import { copyFile, mkdir } from "node:fs/promises";
import { build } from "vite";
import solid from "vite-plugin-solid";

const entry = "src/solid/ui/index.ts";
const external = id => id === "solid-js" || id.startsWith("solid-js/");
await mkdir("dist/solid/ui", { recursive: true });
await copyFile("src/solid/ui/theme.css", "dist/solid/ui/theme.css");
await mkdir("dist/solid/ui/add-friend", { recursive: true });
await copyFile("src/solid/ui/add-friend/add-friend.css", "dist/solid/ui/add-friend/add-friend.css");
for (const ssr of [false, true]) {
  await build({
    configFile: false,
    plugins: [solid({ ssr: true })],
    build: {
      outDir: "dist/solid/ui",
      emptyOutDir: false,
      ...(ssr ? { ssr: entry } : { lib: { entry, formats: ["es"] } }),
      rollupOptions: { external, output: { entryFileNames: ssr ? "index.server.js" : "index.js" } },
    },
  });
}
