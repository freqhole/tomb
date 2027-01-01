import { describe, expect, it, vi } from "vitest";
import type { LychgateClient } from "../../lychgate/client.js";
import { createLychgateAccount } from "./lychgate-account.js";

const id = "00000000-0000-4000-8000-000000000001";
const group = { id, name: "team", color: null, created_at: 1, is_admin: true };
function client() {
  return {
    transport: {
      registerStart: vi.fn(),
      registerFinish: vi.fn(),
      loginStart: vi.fn(),
      loginFinish: vi.fn(),
      whoami: vi.fn(async () => ({ authenticated: true, userId: id, username: "alice" })),
    },
    groups: vi.fn(async () => [group]),
    createGroup: vi.fn(async () => group),
    members: vi.fn(async () => [{ identity_id: id, username: "alice", is_admin: true }]),
    changeMember: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
  } satisfies LychgateClient;
}
describe("lychgate account state", () => {
  it("clears stale account and membership data when session refresh fails", async () => {
    const adapter = client(),
      onError = vi.fn();
    const state = createLychgateAccount(adapter, onError);
    await state.refresh();
    await state.selectGroup(id);
    expect(state.members()).toHaveLength(1);
    adapter.transport.whoami.mockRejectedValueOnce(new Error("hub unavailable"));
    await state.refresh();
    expect(state.account()).toBeNull();
    expect(state.groups()).toEqual([]);
    expect(state.members()).toBeNull();
    expect(state.error()).toBe("hub unavailable");
    expect(onError).toHaveBeenCalled();
  });
  it("drops member controls on denied mutation and admin revocation", async () => {
    const adapter = client();
    const state = createLychgateAccount(adapter, vi.fn());
    await state.refresh();
    await state.selectGroup(id);
    adapter.changeMember.mockRejectedValueOnce(new Error("permission denied"));
    await state.changeMember(id, "demote");
    expect(state.members()).toBeNull();
    expect(state.error()).toBe("permission denied");
    adapter.groups.mockResolvedValueOnce([{ ...group, is_admin: false }]);
    await state.changeMember(id, "remove");
    expect(state.selectedGroup()).toBeNull();
    expect(state.members()).toBeNull();
  });
  it("reports a completed ceremony that did not establish a browser session", async () => {
    const adapter = client();
    const state = createLychgateAccount(
      {
        ...adapter,
        transport: { ...adapter.transport, whoami: async () => ({ authenticated: false }) },
      },
      vi.fn(),
    );
    await state.refresh(true);
    expect(state.account()).toBeNull();
    expect(state.error()).toContain("did not establish a browser session");
  });
});
