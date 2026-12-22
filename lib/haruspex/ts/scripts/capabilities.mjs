import { capabilityReport } from "./capability-gaps.mjs";

const report = capabilityReport();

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
