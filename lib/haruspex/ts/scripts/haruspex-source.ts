// source aliases for storybook and example dev servers; example production builds use dist.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const library = new URL("../", import.meta.url);
const { exports } = JSON.parse(readFileSync(new URL("package.json", library), "utf8")) as {
  exports: Record<string, string | { browser?: string; import: string }>;
};

export const haruspexSource = Object.entries(exports).map(([subpath, target]) => {
  const dist = typeof target === "string" ? target : target.browser ?? target.import;
  if (!dist?.startsWith("./dist/")) {
    throw new Error(`haruspex-source: cannot map export "${subpath}" to src; give it a "./dist/..." path (string, browser or import)`);
  }
  const source = fileURLToPath(new URL(dist.replace("./dist/", "./src/"), library));
  const ts = source.replace(/\.js$/, ".ts");
  return {
    find: new RegExp(`^@freqhole/haruspex${subpath.slice(1).replace(/\./g, "\\.")}$`),
    replacement: existsSync(ts) ? ts : source,
  };
});

export const haruspexWasmAssets = ["**/*.wasm"];
