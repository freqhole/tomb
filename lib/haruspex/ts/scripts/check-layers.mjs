import { globSync, readFileSync } from "node:fs";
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

for (const path of globSync("src/**/*.ts?(x)").map(path => path.replaceAll("\\", "/")).sort()) {
  if (path.startsWith("src/testing/") || /\.test\.tsx?$/.test(path)) continue;
  const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  function visit(node) {
    const specifier = importPath(node);
    if (specifier && ts.isStringLiteralLike(specifier) && /(?:^|\/)testing(?:\/|$)/.test(specifier.text)) {
      const { line } = file.getLineAndCharacterOfPosition(specifier.getStart(file));
      console.error(`${path}:${line + 1}: production code cannot import ${specifier.text}`);
      process.exitCode = 1;
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
}
