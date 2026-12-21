import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

import { decideReachability, parseReachability } from "./reachability.js";

const cases = JSON.parse(readFileSync(new URL(
  "../../../../rust/fixtures/reachability/decisions.json", import.meta.url,
), "utf8")) as readonly {
  reachability: Parameters<typeof decideReachability>[0];
  edge: Parameters<typeof decideReachability>[1];
  message: Parameters<typeof decideReachability>[2];
  hasOutboundPending: boolean;
  expected: ReturnType<typeof decideReachability>;
}[];

it.each(cases)("$reachability $edge $message (outbound: $hasOutboundPending)", (row) => {
  expect(decideReachability(row.reachability, row.edge, row.message, row.hasOutboundPending)).toBe(row.expected);
});

it("fails closed on reserved and malformed settings", () => {
  for (const value of ["network", "everyone", false, {}, null, undefined]) {
    expect(parseReachability(value)).toBe("nobody");
  }
});
