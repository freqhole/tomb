// dev-only vite aliases: `@freqhole/haruspex/*` resolves to the library sources, so a library
// edit shows up without `npm run build`. production builds keep using the package's `dist/`.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const library = new URL("../ts/", import.meta.url);
const { exports } = JSON.parse(readFileSync(new URL("package.json", library), "utf8")) as {
  exports: Record<string, string | { browser?: string; import: string }>;
};

export const haruspexSource = Object.entries(exports).map(([subpath, target]) => {
  const dist = typeof target === "string" ? target : target.browser ?? target.import;
  const source = fileURLToPath(new URL(dist.replace("./dist/", "./src/"), library));
  const ts = source.replace(/\.js$/, ".ts");
  return {
    find: new RegExp(`^@freqhole/haruspex${subpath.slice(1).replace(/\./g, "\\.")}$`),
    replacement: existsSync(ts) ? ts : source,
  };
});

export const haruspexWasmAssets = ["**/*.wasm"];
