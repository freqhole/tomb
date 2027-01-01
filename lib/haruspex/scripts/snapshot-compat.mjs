import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const tag = process.argv[2];
if (!tag || !/^[0-9A-Za-z._-]+$/.test(tag)) {
  throw new Error("usage: node snapshot-compat.mjs <release-tag>");
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const compat = resolve(root, "lib/haruspex/rust/fixtures/compat");
const outputDirectory = resolve(compat, `release-${tag}`);
const output = resolve(outputDirectory, "snapshot.json");
const prefix = "lib/haruspex/rust/fixtures/protocol/";
const commit = execFileSync("git", ["rev-parse", "--verify", `refs/tags/${tag}^{commit}`], {
  cwd: root,
  encoding: "utf8",
}).trim();
const inventory = execFileSync("git", ["ls-tree", "-r", "--name-only", commit, "--", prefix], {
  cwd: root,
  encoding: "utf8",
})
  .split("\n")
  .filter((path) => /^lib\/haruspex\/rust\/fixtures\/protocol\/[^/]+\.json$/.test(path))
  .sort();

if (inventory.length === 0) {
  throw new Error(`${tag}: no top-level protocol fixtures found`);
}

try {
  await access(output);
  throw new Error(`${output}: refusing to overwrite an existing snapshot`);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

const cases = inventory.map((source) => {
  const bytes = execFileSync("git", ["show", `${commit}:${source}`], {
    cwd: root,
    encoding: "buffer",
  });
  const text = bytes.toString("utf8");
  return {
    name: source.slice(prefix.length),
    category: "wire-snapshot",
    source: `${tag}@${commit}:${source}`,
    sourceSha256: createHash("sha256").update(bytes).digest("hex"),
    sourceBytesBase64: bytes.toString("base64"),
    input: JSON.parse(text),
  };
});

await mkdir(outputDirectory, { recursive: true });
await writeFile(output, `${JSON.stringify(cases, null, 2)}\n`, { flag: "wx" });
process.stdout.write(`${cases.length} protocol fixture snapshots written to ${output}\n`);
