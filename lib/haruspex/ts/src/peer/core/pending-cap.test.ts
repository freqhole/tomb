import { expect, it } from "vitest";
import type { PendingRequest } from "../../social/core/model/codec.js";
import { pendingOverflow } from "./pending-cap.js";

const request = (id: string, received_at: number, status = "pending", deleted_at: number | null = null) =>
  ({ id, received_at, status, deleted_at }) as unknown as PendingRequest;

it("ignores nothing up to the cap", () => {
  expect(pendingOverflow([request("a", 1), request("b", 2)], 2)).toEqual([]);
});

it("ignores the oldest unanswered requests past the cap", () => {
  const requests = [
    request("new", 30), request("old", 10), request("answered", 5, "accepted"),
    request("gone", 1, "pending", 2), request("mid", 20),
  ];
  expect(pendingOverflow(requests, 1).map(({ id }) => id)).toEqual(["old", "mid"]);
});
