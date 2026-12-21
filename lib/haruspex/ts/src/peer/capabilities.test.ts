import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { IMPLEMENTED_CAPABILITIES } from "./peer.js";

it("accounts for every peer capability in the facade or capability gaps", () => {
  const file = ts.createSourceFile("api.ts", readFileSync(new URL("./api.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest);
  const contract = file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === "PeerCapability");
  if (!contract || !ts.isTypeAliasDeclaration(contract) || !ts.isUnionTypeNode(contract.type)) {
    throw new Error("expected a peer capability union");
  }
  const gaps = execFileSync(process.execPath, ["scripts/capabilities.mjs"], {
    cwd: new URL("../../", import.meta.url),
    encoding: "utf8",
  });
  const covered = new Set<string>(IMPLEMENTED_CAPABILITIES);
  for (const [, name] of gaps.matchAll(/^peer\.(\w+):$/gm)) covered.add(name);
  const names = contract.type.types.map((node) => {
    if (!ts.isLiteralTypeNode(node) || !ts.isStringLiteral(node.literal)) throw new Error("expected a capability name");
    return node.literal.text;
  });
  expect(names.filter((name) => !covered.has(name))).toEqual([]);
});
