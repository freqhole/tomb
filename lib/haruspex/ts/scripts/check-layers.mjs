import { globSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";

function importPath(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isExternalModuleReference(node)) return node.expression;
  if (ts.isLiteralTypeNode(node) && ts.isImportTypeNode(node.parent)) return node.literal;
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (callee.kind === ts.SyntaxKind.ImportKeyword || ts.isIdentifier(callee) && callee.text === "require") {
      return node.arguments[0];
    }
  }
}

function typeOnly(node) {
  if (ts.isImportTypeNode(node.parent)) return true;
  if (ts.isImportDeclaration(node)) {
    const clause = node.importClause;
    if (clause?.isTypeOnly) return true;
    if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      return clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(binding => binding.isTypeOnly);
    }
  }
  if (ts.isExportDeclaration(node)) {
    return node.isTypeOnly || (node.exportClause && ts.isNamedExports(node.exportClause) &&
      node.exportClause.elements.length > 0 && node.exportClause.elements.every(binding => binding.isTypeOnly));
  }
  return ts.isImportEqualsDeclaration(node.parent) && node.parent.isTypeOnly;
}

const runtimeImports = new Map();
for (const path of globSync("src/**/*.ts?(x)").map(path => path.replaceAll("\\", "/")).sort()) {
  if (path.startsWith("src/testing/") || /\.test\.tsx?$/.test(path)) continue;
  const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  const imports = [];
  runtimeImports.set(path, imports);
  function visit(node) {
    const specifier = importPath(node);
    if (specifier && ts.isStringLiteralLike(specifier)) {
      if (/(?:^|\/)testing(?:\/|$)/.test(specifier.text)) {
        const { line } = file.getLineAndCharacterOfPosition(specifier.getStart(file));
        console.error(`${path}:${line + 1}: production code cannot import ${specifier.text}`);
        process.exitCode = 1;
      }
      if (specifier.text.startsWith(".") && !typeOnly(node)) {
        imports.push(posix.join(posix.dirname(path), specifier.text).replace(/\.js(x?)$/, ".ts$1"));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}

// remote snapshots reuse these pure projections, not the local peer that supplies their inputs.
const sharedProjections = new Set([
  "src/peer/core/chat/view.ts",
  "src/peer/core/groups/view.ts",
  "src/peer/core/limits/count.ts",
  "src/peer/core/profile/rules.ts",
]);
const remoteEntry = "src/peer/bootstrap/remote.ts";
const remoteGraph = new Map([[remoteEntry, remoteEntry]]);
for (const [path, chain] of remoteGraph) {
  if ((path.startsWith("src/peer/core/") && !sharedProjections.has(path)) ||
      /^src\/peer\/(?:assemble|peer|bootstrap\/web)\.ts$/.test(path) ||
      path.startsWith("src/seal/wasm/") || path.endsWith(".wasm")) {
    console.error(`remote peer cannot import local runtime: ${chain}`);
    process.exitCode = 1;
    continue;
  }
  for (const target of runtimeImports.get(path) ?? []) {
    if (!remoteGraph.has(target)) remoteGraph.set(target, `${chain} -> ${target}`);
  }
}
