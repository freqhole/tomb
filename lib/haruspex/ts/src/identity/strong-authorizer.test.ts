import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { UnavailableStrongAuthorizer } from "./index.js";

function fixture(name: string): string {
  return readFileSync(
    new URL(`../../../rust/fixtures/identity/${name}.json`, import.meta.url),
    "utf8",
  );
}

describe("unavailable strong authorizer", () => {
  it("denies shared cases and real captured assertions", async () => {
    const data = JSON.parse(fixture("strong-unavailable")) as {
      cases: { operation: string; proof: string | null; expected: string }[];
    };
    const authorizer = new UnavailableStrongAuthorizer();
    const caller = { nodeId: "device", role: "admin" as const };
    for (const testCase of data.cases) {
      const assertion = testCase.proof === null ? undefined : { proof: testCase.proof };
      expect(await authorizer.requireStrong(caller, testCase.operation, assertion)).toEqual({
        ok: false,
        error: { kind: testCase.expected.replaceAll("_", "-") },
      });
    }

    for (const name of ["assertions/real/passkey", "assertions/real/fido-security-key"]) {
      expect(await authorizer.requireStrong(caller, "rotate_key", { proof: fixture(name) }))
        .toEqual({ ok: false, error: { kind: "unavailable" } });
    }
  });
});
