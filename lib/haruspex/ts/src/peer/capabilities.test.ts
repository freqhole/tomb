import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import ts from "typescript";
import { expect, it } from "vitest";
import { IMPLEMENTED_CAPABILITIES } from "./peer.js";

function contractNames(): string[] {
  const file = ts.createSourceFile("api.ts", readFileSync(new URL("./api.ts", import.meta.url), "utf8"), ts.ScriptTarget.Latest);
  const contract = file.statements.find((node) => ts.isTypeAliasDeclaration(node) && node.name.text === "PeerCapability");
  if (!contract || !ts.isTypeAliasDeclaration(contract) || !ts.isUnionTypeNode(contract.type)) {
    throw new Error("expected a peer capability union");
  }
  return contract.type.types.map((node) => {
    if (!ts.isLiteralTypeNode(node) || !ts.isStringLiteral(node.literal)) throw new Error("expected a capability name");
    return node.literal.text;
  });
}

const scan = JSON.parse(execFileSync(process.execPath, ["scripts/capabilities.mjs", "--json"], {
  cwd: new URL("../../", import.meta.url),
  encoding: "utf8",
})) as {
  annotated: Record<string, string[]>;
  implemented: string[];
  gaps: { capability: string; files: string[] }[];
};

it("names only capabilities of the contract in every needs annotation", () => {
  const known = new Set(contractNames());
  const unknown = Object.entries(scan.annotated)
    .filter(([name]) => !known.has(name))
    .map(([name, files]) => `peer.${name} (${files.join(", ")})`);
  expect(unknown).toEqual([]);
});

it("accounts for every peer capability: implemented, or annotated somewhere as a gap", () => {
  const covered = new Set<string>([...IMPLEMENTED_CAPABILITIES, ...Object.keys(scan.annotated)]);
  expect(contractNames().filter((name) => !covered.has(name))).toEqual([]);
});

it("implements only capabilities that exist", () => {
  const known = new Set(contractNames());
  expect([...IMPLEMENTED_CAPABILITIES].filter((name) => !known.has(name))).toEqual([]);
});

it("lists ignoring requests as a gap without marking other responses unavailable", () => {
  expect(scan.implemented).toContain("respondToRequest");
  expect(scan.gaps).toContainEqual(expect.objectContaining({
    capability: "peer.ignoreRequest",
    files: expect.arrayContaining(["src/solid/ui/requests/request-card.tsx"]),
  }));
  expect(scan.gaps).not.toContainEqual(expect.objectContaining({ capability: "peer.respondToRequest" }));
});

it("keeps no duplicate capability names in the contract", () => {
  const names = contractNames();
  expect(new Set(names).size).toBe(names.length);
});
