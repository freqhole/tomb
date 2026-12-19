import { describe, expect, it, vi } from "vitest";
import { adminKnockInboxDeps, knockRowErrors, type KnockRow } from "./knocks.js";
import type { AdminDispatch } from "./dispatch.js";

const knock: KnockRow = {
  id: "k1",
  node_id: "n".repeat(64),
  username: "pi",
  message: "",
  status: "pending",
  created_at: 1,
};

function dispatchReturning(result: unknown) {
  const dispatchOrThrow = vi.fn().mockResolvedValue(result);
  return { dispatch: { dispatchOrThrow } as AdminDispatch, dispatchOrThrow };
}

describe("adminKnockInboxDeps", () => {
  it("lists pending or all knocks through the matching command and validates rows", async () => {
    const { dispatch, dispatchOrThrow } = dispatchReturning([knock]);
    const deps = adminKnockInboxDeps(dispatch);
    expect(await deps.listKnocks(false)).toEqual([knock]);
    await deps.listKnocks(true);
    expect(dispatchOrThrow.mock.calls.map((call) => call[0])).toEqual([
      "knocks_list",
      "knocks_list_all",
    ]);
    await expect(
      adminKnockInboxDeps(dispatchReturning([{ id: 1 }]).dispatch).listKnocks(false),
    ).rejects.toThrow();
    await expect(
      adminKnockInboxDeps(
        dispatchReturning([{ ...knock, status: "unknown" }]).dispatch,
      ).listKnocks(false),
    ).rejects.toThrow();
  });

  it("sends the accept decision in the wire shape", async () => {
    const { dispatch, dispatchOrThrow } = dispatchReturning(null);
    await adminKnockInboxDeps(dispatch).acceptKnock(knock, { role: "member", userId: "u1" });
    expect(dispatchOrThrow).toHaveBeenCalledWith("knocks_accept", {
      knock_id: "k1",
      role: "member",
      username: null,
      user_id: "u1",
    });
  });

  it("rejects, deletes and rejects all", async () => {
    const { dispatch, dispatchOrThrow } = dispatchReturning({ rejected: 3 });
    const deps = adminKnockInboxDeps(dispatch);
    await deps.rejectKnock(knock);
    await deps.deleteKnock(knock);
    expect(await deps.rejectAllKnocks?.()).toEqual({ rejected: 3 });
    expect(dispatchOrThrow).toHaveBeenCalledWith("knocks_reject", { knock_id: "k1" });
    expect(dispatchOrThrow).toHaveBeenCalledWith("knocks_delete", { knock_id: "k1" });
    const none = adminKnockInboxDeps(dispatchReturning(null).dispatch);
    expect((await none.rejectAllKnocks?.())?.rejected).toBe(0);
  });

  it("maps a failed command's structured errors, else the thrown message", () => {
    const failed = Object.assign(new Error("accept failed"), {
      response: { errors: [{ error_type: "knock_already_processed", title: "t", detail: "d" }] },
    });
    expect(knockRowErrors("accept", failed)).toEqual([
      { action: "accept", title: "t", detail: "d", errorType: "knock_already_processed" },
    ]);
    expect(knockRowErrors("reject", new Error("boom"))).toEqual([
      { action: "reject", detail: "boom" },
    ]);
  });
});
