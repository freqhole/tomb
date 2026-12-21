import { IMPLEMENTED_CAPABILITIES } from "../src/peer/capabilities.ts";
import { collectNeeds } from "./needs.mjs";

const needs = collectNeeds();

// the machine-readable form is read by the test that keeps annotations and the contract in step.
if (process.argv.includes("--json")) {
  console.log(JSON.stringify({
    annotated: Object.fromEntries([...needs].map(([name, files]) => [name, [...files]])),
    implemented: [...IMPLEMENTED_CAPABILITIES],
  }));
  process.exit(0);
}

const gaps = new Map();
for (const [capability, files] of needs) {
  if (!IMPLEMENTED_CAPABILITIES.has(capability)) gaps.set(capability, files);
}

console.log(`peer capability gaps (${gaps.size}):`);
for (const capability of [...gaps.keys()].sort()) {
  console.log(`peer.${capability}:`);
  for (const file of gaps.get(capability)) console.log(`  ${file}`);
}
