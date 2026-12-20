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

afterEach(() => {
  vi.clearAllMocks();
});

it("does not add an invalid deep-link payload to shared items", async () => {
  await expect(recordSharedItemFromToken("not-a-share-token")).resolves.toBeNull();
  expect(db.put).not.toHaveBeenCalled();
  expect(db.get).not.toHaveBeenCalled();
});
