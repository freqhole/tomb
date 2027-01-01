// @vitest-environment jsdom

import { afterEach, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
  getAll: vi.fn(async () => []),
}));

vi.mock("./db", () => ({
  initAppDB: vi.fn(async () => db),
}));

import { recordSharedItemFromToken } from "./sharedItems";
import { encodeShareToken } from "../../../utils/permalink";

afterEach(() => {
  vi.clearAllMocks();
});

it("does not add an invalid deep-link payload to shared items", async () => {
  await expect(recordSharedItemFromToken("not-a-share-token")).resolves.toBeNull();
  expect(db.put).not.toHaveBeenCalled();
  expect(db.get).not.toHaveBeenCalled();
});

it("stores canonical source keys while retaining the legacy iroh dedupe id", async () => {
  const bare = "ab".repeat(32);
  const payload = { v: 1 as const, s: { n: bare }, k: "song" as const, i: "song-1" };
  const first = await recordSharedItemFromToken(encodeShareToken(payload));
  const second = await recordSharedItemFromToken(encodeShareToken({
    ...payload, s: { n: ` ed25519-v1:${bare.toUpperCase()} ` },
  }));
  expect(first?.id).toBe(`song|song-1||${bare}|`);
  expect(second?.id).toBe(first?.id);
  expect(first?.source_node_id).toBe(`ed25519-v1:${bare}`);
});
