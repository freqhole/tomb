import { expect, it } from "vitest";
import { randomIds } from "./clock.js";

it("generates unique ids with the requested purpose prefix", () => {
  const ids = Array.from({ length: 10_000 }, () => randomIds.next("peer:decision"));

  expect(new Set(ids).size).toBe(10_000);
  expect(ids.every((id) => id.startsWith("peer:decision:"))).toBe(true);
});
