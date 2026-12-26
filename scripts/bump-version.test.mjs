import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const npmFiles = execFileSync("git", ["ls-files", "*package.json", "*package-lock.json"], {
  cwd: root,
  encoding: "utf8",
})
  .trim()
  .split("\n")
  .filter((file) => existsSync(join(root, file)));
const unversionedExamples = new Set([
  "lib/haruspex/examples/hello-pwa",
  "lib/haruspex/examples/hello-tauri",
  "lib/haruspex/examples/necropolis/shell",
  "lib/haruspex/examples/necropolis/web",
]);
const files = [
  "Makefile",
  "Cargo.toml",
  "Cargo.lock",
  "scripts/sync-local-package-locks.mjs",
  "lib/midden/Cargo.toml",
  "lib/midden/Cargo.lock",
  "client/charnel/src-tauri/plugins/tauri-plugin-android-media-session/Cargo.toml",
  "client/charnel/src-tauri/tauri.conf.json",
  "client/charnel/src-tauri/gen/apple/project.yml",
  "client/charnel/src-tauri/gen/apple/charnel_iOS/Info.plist",
  "client/charnel/src/version.ts",
  "client/charnel/public/about.html",
  "client/spume/src/version.ts",
  "freqhole.net/src/version.ts",
  "assets/config/freqhole-config.toml",
  ...npmFiles,
];

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "tomb-bump-version-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of files) {
    const destination = join(dir, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(root, file), destination);
  }
  return dir;
}

function packageVersion(lock, name) {
  const match = lock.match(
    new RegExp(`\\[\\[package\\]\\]\\nname = "${name}"\\nversion = "([^"]+)"`),
  );
  assert.ok(match, `${name} missing from lockfile`);
  return match[1];
}

test("bump-version updates Cargo and tracked npm package versions", (t) => {
  const dir = fixture(t);
  const version = "9.8.7";
  const rootLockBefore = readFileSync(join(dir, "Cargo.lock"), "utf8");
  const middenLockBefore = readFileSync(join(dir, "lib/midden/Cargo.lock"), "utf8");

  execFileSync("make", ["bump-version", `NEW_VERSION=${version}`], { cwd: dir });

  const rootLock = readFileSync(join(dir, "Cargo.lock"), "utf8");
  const middenLock = readFileSync(join(dir, "lib/midden/Cargo.lock"), "utf8");
  for (const name of [
    "grimoire",
    "cli",
    "server",
    "charnel",
    "rathole",
    "client-codegen",
    "haruspex",
    "reliquary",
    "midden",
    "tauri-plugin-android-media-session",
  ]) {
    assert.equal(packageVersion(rootLock, name), version);
  }
  assert.equal(packageVersion(middenLock, "midden"), version);
  assert.equal(packageVersion(rootLock, "anyhow"), packageVersion(rootLockBefore, "anyhow"));
  assert.equal(packageVersion(middenLock, "anyhow"), packageVersion(middenLockBefore, "anyhow"));
  assert.match(readFileSync(join(dir, "lib/midden/Cargo.toml"), "utf8"), /version = "9\.8\.7"/);
  assert.match(
    readFileSync(
      join(dir, "client/charnel/src-tauri/plugins/tauri-plugin-android-media-session/Cargo.toml"),
      "utf8",
    ),
    /version = "9\.8\.7"/,
  );

  for (const file of npmFiles) {
    if (file === "lib/midden/package-lock.json") continue;
    const data = JSON.parse(readFileSync(join(dir, file), "utf8"));
    if (unversionedExamples.has(dirname(file))) {
      assert.equal(data.version, undefined, file);
      if (file.endsWith("package-lock.json")) {
        assert.equal(data.packages[""].version, undefined, file);
      }
      continue;
    }
    assert.equal(data.version, version, file);
    if (file.endsWith("package-lock.json")) {
      assert.equal(data.packages[""].version, version, file);
    }
  }
  for (const file of [
    "client/spume/package-lock.json",
    "client-codegen/freqhole-api-client/package-lock.json",
    "lib/haruspex/examples/hello-pwa/package-lock.json",
  ]) {
    const lock = JSON.parse(readFileSync(join(dir, file), "utf8"));
    for (const entry of Object.values(lock.packages)) {
      if (entry.link && entry.resolved.startsWith("../")) {
        assert.equal(lock.packages[entry.resolved].version, version, `${file}: ${entry.resolved}`);
      }
    }
  }
  assert.equal(
    readFileSync(join(dir, "lib/midden/package-lock.json"), "utf8"),
    readFileSync(join(root, "lib/midden/package-lock.json"), "utf8"),
  );
});

for (const missing of ["Cargo.lock", "lib/midden/pkg/package.json"]) {
  test(`bump-version fails when ${missing} is missing`, (t) => {
    const dir = fixture(t);
    rmSync(join(dir, missing));
    const result = spawnSync("make", ["bump-version", "NEW_VERSION=9.8.7"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
  });
}
