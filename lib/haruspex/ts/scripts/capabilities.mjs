import { IMPLEMENTED_CAPABILITIES } from "../src/peer/capabilities.ts";
import { collectNeeds } from "./needs.mjs";

const needs = collectNeeds();
const gaps = [...needs]
  .filter(([name]) => !IMPLEMENTED_CAPABILITIES.has(name))
  .sort(([left], [right]) => left.localeCompare(right))
  .map(([name, files]) => ({
    capability: `peer.${name}`,
    milestone: null,
    files: [...files],
  }));
const report = {
  annotated: Object.fromEntries([...needs].map(([name, files]) => [name, [...files]])),
  implemented: [...IMPLEMENTED_CAPABILITIES],
  gaps,
};

// the machine-readable form is read by the test that keeps annotations and the contract in step.
if (process.argv.includes("--json")) {
  console.log(JSON.stringify(report));
  process.exit(0);
}

console.log(`peer capability gaps (${report.gaps.length}):`);
for (const { capability, milestone, files } of report.gaps) {
  console.log(`${capability} [${milestone ?? "needs milestone"}]:`);
  for (const file of files) console.log(`  ${file}`);
}
