import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import { RELAY_KINDS, relayKind } from "./kinds.js";

it("matches the rust kinds registry through the shared fixture", () => {
  const fixture = JSON.parse(readFileSync(
    new URL("../../../rust/fixtures/relay/v2/kinds.json", import.meta.url), "utf8",
  )) as { kinds: unknown };
  expect(RELAY_KINDS).toStrictEqual(fixture.kinds);
  expect(relayKind("haruspex:mls")?.kind).toBe("haruspex:mls");
  expect(relayKind("haruspex:anything")).toBeUndefined();
});
