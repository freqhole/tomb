import { globSync, readFileSync } from "node:fs";
import { IMPLEMENTED_CAPABILITIES } from "../src/peer/capabilities.ts";

const gaps = new Map();
for (const file of globSync(["src/**/*", "stories/**/*"]).sort()) {
  if (!/\.(?:[cm]?[jt]sx?|mdx?)$/.test(file)) continue;
  for (const [, capability] of readFileSync(file, "utf8").matchAll(/\bneeds:\s*peer\.([A-Za-z]\w*)\b/g)) {
    if (IMPLEMENTED_CAPABILITIES.has(capability)) continue;
    const files = gaps.get(capability) ?? new Set();
    files.add(file);
    gaps.set(capability, files);
  }
}

console.log(`peer capability gaps (${gaps.size}):`);
for (const capability of [...gaps.keys()].sort()) {
  console.log(`peer.${capability}:`);
  for (const file of gaps.get(capability)) console.log(`  ${file}`);
}
