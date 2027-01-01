import { describe, expect, it, vi } from "vitest";
import {
  checkPendingApprovals,
  type PendingApproval,
  type PendingApprovalCheckerDeps,
} from "./pending-checker.js";

const pending: PendingApproval[] = [
  { id: "accepted", peer_addr: "peer-accepted", stage: "knock_pending" },
  { id: "rejected", peer_addr: "peer-rejected", stage: "knock_pending" },
  { id: "waiting", peer_addr: "peer-waiting", stage: "knock_pending" },
  { id: "unreachable", peer_addr: "peer-unreachable", stage: "knock_pending" },
  { id: "resolved", peer_addr: "peer-resolved", stage: "knock_accepted" },
];

function makeDeps(overrides: Partial<PendingApprovalCheckerDeps> = {}): PendingApprovalCheckerDeps {
  return {
    listPending: vi.fn(async () => pending),
    knockStatus: vi.fn(async (): Promise<"pending"> => "pending"),
    promote: vi.fn(async () => ({ name: "approved remote" })),
    deletePending: vi.fn(async () => {}),
    markStage: vi.fn(async () => {}),
    notify: vi.fn(),
    ...overrides,
  };
}

describe("checkPendingApprovals", () => {
  it("promotes accepted requests, marks rejected requests and leaves pending ones alone", async () => {
    const deps = makeDeps({
      knockStatus: vi.fn(async (
        peerAddr: string,
      ): Promise<"pending" | "accepted" | "rejected"> => {
        if (peerAddr === "peer-accepted") return "accepted";
        if (peerAddr === "peer-rejected") return "rejected";
        return "pending";
      }),
    });

    await checkPendingApprovals(deps);

    expect(deps.promote).toHaveBeenCalledWith("peer-accepted");
    expect(deps.deletePending).toHaveBeenCalledWith("accepted");
    expect(deps.notify).toHaveBeenCalledWith("access granted - approved remote added");
    expect(deps.markStage).toHaveBeenCalledWith("rejected", "knock_rejected");
    expect(deps.knockStatus).toHaveBeenCalledTimes(4);
    expect(deps.markStage).not.toHaveBeenCalledWith("waiting", expect.anything());
  });

  it("marks an accepted request for manual completion when promotion fails", async () => {
    const deps = makeDeps({
      knockStatus: vi.fn(async (): Promise<"accepted"> => "accepted"),
      promote: vi.fn(async () => {
        throw new Error("already exists");
      }),
    });

    await checkPendingApprovals(deps);

    expect(deps.markStage).toHaveBeenCalledWith("accepted", "knock_accepted");
    expect(deps.deletePending).not.toHaveBeenCalled();
    expect(deps.notify).not.toHaveBeenCalled();
  });

  it("leaves an unreachable approval pending", async () => {
    const deps = makeDeps({
      knockStatus: vi.fn(async (peerAddr: string): Promise<"pending"> => {
        if (peerAddr === "peer-unreachable") throw new Error("offline");
        return "pending";
      }),
    });

    await checkPendingApprovals(deps);

    expect(deps.markStage).not.toHaveBeenCalled();
    expect(deps.promote).not.toHaveBeenCalled();
  });
});
