import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

for (const filename of process.argv.slice(2)) {
  const contents = readFileSync(filename, "utf8");
  const lock = JSON.parse(contents);
  for (const entry of Object.values(lock.packages)) {
    if (!entry.link || !entry.resolved.startsWith("../")) continue;
    const linked = lock.packages[entry.resolved];
    if (!linked) throw new Error(`missing ${entry.resolved} in ${filename}`);
    const manifest = JSON.parse(
      readFileSync(resolve(dirname(filename), entry.resolved, "package.json"), "utf8"),
    );
    if (typeof manifest.version !== "string") {
      throw new Error(`missing version for ${entry.resolved} in ${filename}`);
    }
    linked.version = manifest.version;
  }
  const indent = contents.match(/\n( +)"/)?.[1] ?? "  ";
  writeFileSync(filename, `${JSON.stringify(lock, null, indent)}\n`);
}
