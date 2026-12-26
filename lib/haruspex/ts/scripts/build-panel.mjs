import { build } from "vite";
import solid from "vite-plugin-solid";

const entry = "src/solid/panel/index.ts";
const external = id => id === "solid-js" || id.startsWith("solid-js/");
const common = {
  configFile: false,
  plugins: [solid({ ssr: true })],
};

await build({
  ...common,
  build: {
    outDir: "dist/solid/panel",
    emptyOutDir: false,
    lib: { entry, formats: ["es"], fileName: () => "index.js" },
    rollupOptions: { external },
  },
});

await build({
  ...common,
  plugins: [solid({ ssr: true })],
  build: {
    ssr: entry,
    outDir: "dist/solid/panel",
    emptyOutDir: false,
    rollupOptions: { external, output: { entryFileNames: "index.server.js" } },
  },
});
