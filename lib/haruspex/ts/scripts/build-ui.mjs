import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { build } from "vite";
import solid from "vite-plugin-solid";

const source = "src/solid/ui";
const output = "dist/solid/ui";
const shareCodec = id => id.endsWith("/share/codec.js");
const external = id => id === "solid-js" || id.startsWith("solid-js/") || id === "emoji-picker-element" || shareCodec(id);
const subpathDependencies = [
  /^zod(?:\/|$)|\/node_modules\/zod\//,
  /\/src\/webauthn\//,
  /\/src\/solid\/ui\/accounts\//,
  /\/src\/solid\/(?:auth-form(?:-view)?|lychgate\/lychgate-account(?:-view)?|lychgate\/lychgate-selector|reauth-flow)\./,
  /^emoji-picker-element(?:\/|$)|\/node_modules\/emoji-picker-element\//,
  /\/src\/solid\/ui\/emoji-picker\//,
];

function checkCoreUiGraph() {
  return {
    name: "check-core-ui-graph",
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        const dependencies = [
          ...chunk.imports,
          ...chunk.dynamicImports,
          ...Object.entries(chunk.modules).filter(([, module]) => module.renderedLength > 0).map(([id]) => id),
        ];
        const unexpected = dependencies.map(id => id.replaceAll("\\", "/")).filter(id =>
          subpathDependencies.some(pattern => pattern.test(id)),
        );
        if (unexpected.length) {
          this.error(`core UI chunk ${chunk.fileName} contains subpath dependencies:\n${unexpected.join("\n")}`);
        }
      }
    },
  };
}

await mkdir(output, { recursive: true });
// copy every stylesheet so theme.css @imports resolve at the same relative paths
for (const file of await readdir(source, { recursive: true })) {
  if (!file.endsWith(".css")) continue;
  await mkdir(join(output, dirname(file)), { recursive: true });
  await copyFile(join(source, file), join(output, file));
}
// the seal wasm is built on its own (`npm run build:seal-wasm`) and loaded from beside its loader.
const sealWasm = "src/seal/wasm/pkg";
if (existsSync(sealWasm)) await cp(sealWasm, "dist/seal/wasm/pkg", { recursive: true });
else console.warn(`${sealWasm} is missing, so dist has no seal wasm: run \`npm run build:seal-wasm\` first`);
for (const subpath of ["", "accounts", "emoji-picker"]) {
  const entry = join(source, subpath, "index.ts");
  await build({
    configFile: false,
    plugins: [solid(), ...(!subpath ? [checkCoreUiGraph()] : [])],
    build: {
      outDir: join(output, subpath),
      emptyOutDir: false,
      lib: { entry, formats: ["es"], fileName: () => "index.js" },
      rollupOptions: {
        external,
        output: { paths: id => shareCodec(id) ? "../../share/codec.js" : id },
      },
    },
  });
}
