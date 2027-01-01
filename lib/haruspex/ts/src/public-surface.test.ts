// check optional public-surface lists against source exports without building the package.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// building a typescript program is slow under coverage instrumentation and parallel workers.
const PROGRAM_TIMEOUT_MS = 30_000;
const SUBPATHS = ["./record", "./social", "./inbox", "./knock", "./panel", "./peer", "./peer/bootstrap", "./peer/bootstrap/remote", "./seal", "./share", "./sounds", "./transport", "./solid/panel", "./solid/ui", "./solid/ui/accounts", "./solid/ui/emoji-picker", "./testing", "./testing/vitest"] as const;
const packageJson: unknown = JSON.parse(readFileSync(join(PACKAGE_DIR, "package.json"), "utf8"));

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

if (!isObject(packageJson) || !isObject(packageJson.exports)) {
  throw new Error("invalid package exports");
}
const packageExports = packageJson.exports;

function listFilename(subpath: string): string {
  return `public-surface/${subpath.slice(2).replaceAll("/", "-")}.txt`;
}

function sourceEntryFor(subpath: string, exports: Record<string, unknown> = packageExports): string | undefined {
  if (!Object.hasOwn(exports, subpath)) return undefined;
  const entry = exports[subpath];
  if (!isObject(entry) || typeof entry.import !== "string") {
    throw new Error(`invalid import export for ${subpath}`);
  }
  const hasBrowser = Object.hasOwn(entry, "browser");
  const publicEntry = hasBrowser ? entry.browser : entry.import;
  if (typeof publicEntry !== "string" ||
      !/^\.\/dist\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.js$/.test(publicEntry)) {
    throw new Error(`invalid ${hasBrowser ? "browser" : "import"} export for ${subpath}`);
  }
  if (hasBrowser && entry.import !== `${publicEntry.slice(0, -3)}.server.js`) {
    throw new Error(`invalid import export for ${subpath}`);
  }
  const sourceBase = join(PACKAGE_DIR, "src", publicEntry.slice("./dist/".length, -3));
  const source = [".ts", ".tsx"].map((extension) => sourceBase + extension).find(existsSync);
  if (!source) throw new Error(`missing source for ${subpath}: ${sourceBase}`);
  return source;
}

let compilerOptions: ts.CompilerOptions | undefined;
let compilerHost: ts.CompilerHost | undefined;

function loadCompilerOptions(): ts.CompilerOptions {
  if (compilerOptions) return compilerOptions;
  const configPath = join(PACKAGE_DIR, "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, PACKAGE_DIR);
  if (parsed.errors.length) {
    throw new Error(ts.formatDiagnostics(parsed.errors, {
      getCurrentDirectory: () => PACKAGE_DIR,
      getCanonicalFileName: (file) => file,
      getNewLine: () => "\n",
    }));
  }
  compilerOptions = { ...parsed.options, noEmit: true };
  return compilerOptions;
}

// cache parsed source files so entries sharing modules parse them once per run.
function loadCompilerHost(options: ts.CompilerOptions): ts.CompilerHost {
  if (compilerHost) return compilerHost;
  const host = ts.createCompilerHost(options);
  const parsedFiles = new Map<string, ts.SourceFile | undefined>();
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    if (!parsedFiles.has(fileName)) {
      parsedFiles.set(fileName, getSourceFile(fileName, languageVersion, onError, shouldCreate));
    }
    return parsedFiles.get(fileName);
  };
  compilerHost = host;
  return host;
}

function exportedNames(source: string): string[] {
  const options = loadCompilerOptions();
  const program = ts.createProgram([source], options, loadCompilerHost(options));
  const sourceFile = program.getSourceFile(source);
  const checker = program.getTypeChecker();
  const symbol = sourceFile && checker.getSymbolAtLocation(sourceFile);
  if (!symbol) throw new Error(`missing module symbol for ${source}`);
  return checker.getExportsOfModule(symbol).map((exported) => exported.getName()).sort();
}

function parseListFile(text: string): string[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

function compareSurface({
  subpath,
  subpathInExports,
  listText,
  names,
}: {
  subpath: string;
  subpathInExports: boolean;
  listText: string | undefined;
  names: string[];
}): string | undefined {
  if (listText === undefined) return undefined;
  const filename = listFilename(subpath);
  const listed = parseListFile(listText);
  const listedSet = new Set(listed);
  const sortedList = [...listed].sort();
  const namesSet = new Set(names);
  const added = names.filter((name) => !listedSet.has(name)).sort();
  const removed = [...listedSet].filter((name) => !namesSet.has(name)).sort();
  const issues: string[] = [];
  if (!subpathInExports) issues.push(`${filename} exists but ${subpath} is missing from package exports`);
  if (!listText.endsWith("\n")) issues.push("list must end with a newline");
  if (listed.some((name) => !name || name.trim() !== name || name.startsWith("#"))) {
    issues.push("list contains blank lines, whitespace, or comments");
  }
  if (listedSet.size !== listed.length) issues.push("list contains duplicates");
  if (listed.some((name, index) => name !== sortedList[index])) {
    issues.push("list is not sorted");
  }
  if (!issues.length && !added.length && !removed.length) return undefined;
  return [
    `public surface of ${subpath} changed`,
    ...issues,
    `added: ${added.join(", ") || "none"}`,
    `removed: ${removed.join(", ") || "none"}`,
    `update ${filename} to match the public exports`,
  ].join("\n");
}

describe("compareSurface", () => {
  const base = { subpath: "./record", subpathInExports: true, names: ["Alpha", "Beta"] };

  it("allows a missing list when the export is missing", () => {
    expect(compareSurface({ ...base, subpathInExports: false, listText: undefined })).toBeUndefined();
  });
  it("allows a missing list when the export exists", () => {
    expect(compareSurface({ ...base, listText: undefined })).toBeUndefined();
  });
  it("rejects a list without an export", () => {
    const result = compareSurface({ ...base, subpathInExports: false, listText: "Alpha\nBeta\n", names: [] });
    expect(result).toContain("public-surface/record.txt exists but ./record is missing");
    expect(result).toContain("added: none\nremoved: Alpha, Beta");
  });
  it("accepts a matching list", () => {
    expect(compareSurface({ ...base, listText: "Alpha\nBeta\n" })).toBeUndefined();
  });
  it("reports added and removed names with an update instruction", () => {
    expect(compareSurface({ ...base, listText: "Alpha\nOld\n" })).toBe(
      "public surface of ./record changed\nadded: Beta\nremoved: Old\nupdate public-surface/record.txt to match the public exports",
    );
  });
  it("rejects unsorted lists", () => {
    expect(compareSurface({ ...base, listText: "Beta\nAlpha\n" })).toContain("list is not sorted");
  });
  it("rejects duplicate names", () => {
    expect(compareSurface({ ...base, listText: "Alpha\nAlpha\nBeta\n" })).toContain("list contains duplicates");
  });
  it("rejects malformed lists", () => {
    for (const [listText, issue] of [
      ["Alpha\nBeta", "list must end with a newline"],
      ["Alpha\nBeta\n\n", "list contains blank lines"],
      ["# comment\nAlpha\nBeta\n", "list contains blank lines"],
    ]) {
      expect(compareSurface({ ...base, listText })).toContain(issue);
    }
  });
});

describe("source exports", () => {
  it("builds without test sources while still typechecking every test", () => {
    const config = (name: string) => {
      const path = join(PACKAGE_DIR, name);
      const read = ts.readConfigFile(path, ts.sys.readFile);
      if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, PACKAGE_DIR);
      if (parsed.errors.length) throw new Error(ts.flattenDiagnosticMessageText(parsed.errors[0].messageText, "\n"));
      return parsed;
    };
    const build = config("tsconfig.build.json");
    const compiled = ts.createProgram(build.fileNames, build.options).getSourceFiles().map(file => file.fileName);
    expect(compiled.filter(file => /(?:\.test\.|\.test-helpers\.|\.fixture\.)/.test(file))).toEqual([]);
    const tests = config("tsconfig.tests.json");
    const testFiles = ts.sys.readDirectory(join(PACKAGE_DIR, "src"), [".ts", ".tsx"])
      .filter(file => /\.test\.tsx?$/.test(file));
    expect(testFiles.length).toBeGreaterThan(0);
    expect(testFiles.filter(file => !tests.fileNames.includes(file))).toEqual([]);
  }, PROGRAM_TIMEOUT_MS);

  it("maps package exports to their actual source entries", () => {
    expect(sourceEntryFor("./protocol")).toBe(join(PACKAGE_DIR, "src/protocol/index.ts"));
    expect(sourceEntryFor("./testing")).toBe(join(PACKAGE_DIR, "src/testing/index.ts"));
    expect(sourceEntryFor("./testing/vitest")).toBe(join(PACKAGE_DIR, "src/testing/vitest.ts"));
    expect(sourceEntryFor("./peer")).toBe(join(PACKAGE_DIR, "src/peer/peer.ts"));
    expect(sourceEntryFor("./peer/bootstrap/remote")).toBe(join(PACKAGE_DIR, "src/peer/bootstrap/remote.ts"));
    expect(sourceEntryFor("./solid/views")).toBe(join(PACKAGE_DIR, "src/solid/views.ts"));
    expect(sourceEntryFor("./solid/panel")).toBe(join(PACKAGE_DIR, "src/solid/panel/index.ts"));
    expect(sourceEntryFor("./solid/ui")).toBe(join(PACKAGE_DIR, "src/solid/ui/index.ts"));
    expect(sourceEntryFor("./solid/ui/accounts")).toBe(join(PACKAGE_DIR, "src/solid/ui/accounts/index.ts"));
    expect(sourceEntryFor("./solid/ui/emoji-picker")).toBe(join(PACKAGE_DIR, "src/solid/ui/emoji-picker/index.ts"));
    expect(sourceEntryFor("./nonexistent")).toBeUndefined();
    expect(listFilename("./solid/views")).toBe("public-surface/solid-views.txt");
  });

  it("publishes client-only styled Solid entrypoints", () => {
    for (const subpath of ["./solid/ui", "./solid/ui/accounts", "./solid/ui/emoji-picker"]) {
      const output = `./dist/${subpath.slice(2)}/index`;
      expect(packageExports[subpath]).toEqual({ types: `${output}.d.ts`, import: `${output}.js` });
    }
  });

  it("rejects malformed exports and missing source files", () => {
    expect(() => sourceEntryFor("./bad", { "./bad": { import: "../other.js" } })).toThrow("invalid import export");
    expect(() => sourceEntryFor("./bad", { "./bad": { import: "./dist/no-such-entry.js" } })).toThrow("missing source");
    expect(() => sourceEntryFor("./bad", { "./bad": { browser: "../other.js", import: "../other.server.js" } })).toThrow("invalid browser export");
    expect(() => sourceEntryFor("./bad", { "./bad": { browser: undefined, import: "./dist/protocol/index.js" } })).toThrow("invalid browser export");
    expect(() => sourceEntryFor("./bad", { "./bad": { browser: "./dist/protocol/index.js", import: "./dist/solid/ui/index.server.js" } })).toThrow("invalid import export");
    expect(() => sourceEntryFor("./bad", { "./bad": { browser: "./dist/protocol/index.js", import: "./dist/protocol/index.js" } })).toThrow("invalid import export");
    expect(() => sourceEntryFor("./bad", { "./bad": { browser: "./dist/no-such-entry.js", import: "./dist/no-such-entry.server.js" } })).toThrow("missing source");
  });

  it("finds value and type exports in sorted order without duplicates", () => {
    const source = sourceEntryFor("./protocol");
    if (!source) throw new Error("missing protocol export");
    const names = exportedNames(source);
    expect(names).toEqual(expect.arrayContaining(["decodeFriendzMessage", "CoreMessage", "FriendzMessage"]));
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
  }, PROGRAM_TIMEOUT_MS);

  it("keeps store conformance suites on the testing entry", () => {
    for (const [subpath, name] of [
      ["./seal", "runSealStoreSuite"],
      ["./inbox", "runInboxStoreSuite"],
    ]) {
      const source = sourceEntryFor(subpath);
      if (!source) throw new Error(`missing ${subpath} export`);
      expect(exportedNames(source)).not.toContain(name);
      const testing = sourceEntryFor("./testing");
      if (!testing) throw new Error("missing testing export");
      expect(exportedNames(testing)).toContain(name);
    }
  }, PROGRAM_TIMEOUT_MS);
});

describe.each(SUBPATHS)("public surface of %s", (subpath) => {
  it("matches its list when one exists", () => {
    const filename = join(PACKAGE_DIR, listFilename(subpath));
    const listText = existsSync(filename) ? readFileSync(filename, "utf8") : undefined;
    if (listText === undefined) return;
    const source = sourceEntryFor(subpath);
    const result = compareSurface({
      subpath,
      subpathInExports: source !== undefined,
      listText,
      names: source ? exportedNames(source) : [],
    });
    expect(result).toBeUndefined();
  }, PROGRAM_TIMEOUT_MS);
});
