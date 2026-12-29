import { describe, expect, it, vi } from "vitest";
import type { Peer, PeerResult } from "../../../peer/api.js";
import type { InviteResult } from "../../../peer/invites.js";
import { shareFragment } from "../../../share/codec.js";
import { createJoinInviteSource } from "./join-invite-source.js";

const authority = `ed25519-v1:${"a".repeat(64)}`;
const friendKey = `ed25519-v1:${"b".repeat(64)}`;
const code = "secret_invite_12345";
const text = shareFragment({
  kind: "invite", nodeId: authority, resourceId: "wall", code,
  relayHints: [friendKey], title: "freqhole", inviter: { name: "nancy", key: friendKey },
});

function setup(initial: InviteResult = { status: "available", role: "viewer", bound: false }) {
  const inspect = vi.fn(async (_input: unknown): Promise<InviteResult> => initial);
  const redeem = vi.fn(async (_input: unknown): Promise<InviteResult> => ({ status: "joined", role: "member" }));
  const addFriend = vi.fn(async (): Promise<PeerResult> => ({ ok: true }));
  const snapshot = vi.fn(async () => ({ friends: { groups: [] } }));
  const values = new Map<string, string>();
  const storage = {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
  const peer = { invites: { inspect, redeem }, addFriend, snapshot } as unknown as Peer;
  return { source: createJoinInviteSource(peer, { resourceId: "wall", storage }), inspect, redeem, addFriend, snapshot, values };
}

describe("peer invite source", () => {
  it("inspects without consuming, never sends relay hints, and reports the granted role", async () => {
    const { source, inspect, redeem, addFriend } = setup();
    const preview = await source.inspect(text);
    expect(preview).toMatchObject({ resource: "freqhole", role: "viewer", inviter: { id: friendKey, name: "nancy" } });
    expect(inspect).toHaveBeenCalledWith({ authority, resource: "wall", code });
    expect(redeem).not.toHaveBeenCalled();
    expect(await preview!.join({ befriend: true })).toEqual({ status: "joined", role: "member" });
    expect(redeem).toHaveBeenCalledWith({ authority, resource: "wall", code });
    expect(addFriend).toHaveBeenCalledExactlyOnceWith(friendKey);
  });

  it.each([
    ["expired", "expired"], ["used_up", "used"], ["revoked", "revoked"],
  ] as const)("maps %s without inventing a role", async (status, expected) => {
    const { source } = setup({ status });
    expect(await source.inspect(text)).toMatchObject({ status: expected, role: undefined, resource: "freqhole" });
  });

  it("does not dial a different app or reveal a private refusal", async () => {
    const { source, inspect } = setup({ status: "unavailable" });
    expect(await source.inspect(text)).toBeNull();
    const wrong = shareFragment({ kind: "invite", nodeId: authority, resourceId: "other", code, title: "skein" });
    expect(await source.inspect(wrong)).toMatchObject({ resource: "app", otherApp: true, otherAppName: "skein" });
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(await source.inspect("not an invite")).toBeNull();
  });

  it("uses the invite's resource when the host app is not specified", async () => {
    const inspect = vi.fn(async (_input: unknown): Promise<InviteResult> => ({ status: "available", role: "viewer", bound: false }));
    const redeem = vi.fn(async (_input: unknown): Promise<InviteResult> => ({ status: "joined", role: "member" }));
    const peer = {
      invites: { inspect, redeem },
      snapshot: async () => ({ friends: { groups: [] } }),
    } as unknown as Peer;
    const source = createJoinInviteSource(peer, { storage: { getItem: () => null, setItem: () => {} } });
    const preview = await source.inspect(text);

    expect(preview).toMatchObject({ resource: "freqhole", role: "viewer" });
    expect(inspect).toHaveBeenCalledWith({ authority, resource: "wall", code });
    expect(await preview!.join({ befriend: false })).toEqual({ status: "joined", role: "member" });
    expect(redeem).toHaveBeenCalledWith({ authority, resource: "wall", code });
  });

  it("does not contact the authority or redeem when the host app differs", async () => {
    const { source, inspect, redeem } = setup();
    const wrong = shareFragment({ kind: "invite", nodeId: authority, resourceId: "other", code, title: "private app title" });

    const preview = await source.inspect(wrong);

    expect(preview).toMatchObject({ resource: "app", otherApp: true, otherAppName: "private app title" });
    expect(await preview!.join({ befriend: false })).toBe(false);
    expect(inspect).not.toHaveBeenCalled();
    expect(redeem).not.toHaveBeenCalled();
  });

  it("uses the generic different-app preview without an invite title", async () => {
    const { source, inspect, redeem } = setup();
    const wrong = shareFragment({ kind: "invite", nodeId: authority, resourceId: "other", code });

    const preview = await source.inspect(wrong);

    expect(preview).toMatchObject({ resource: "app", otherApp: true });
    expect(preview?.otherAppName).toBeUndefined();
    expect(await preview!.join({ befriend: false })).toBe(false);
    expect(inspect).not.toHaveBeenCalled();
    expect(redeem).not.toHaveBeenCalled();
  });

  it("saves the opened text when unreachable and never claims waiting when storage fails", async () => {
    const { source, redeem, values } = setup({ status: "unreachable" });
    redeem.mockResolvedValue({ status: "unreachable" });
    const preview = await source.inspect(text);
    expect(await preview!.join({ befriend: true })).toBe("waiting");
    expect([...values.values()].some(value => JSON.parse(value).includes(text))).toBe(true);
    const peer = { invites: { inspect: async () => ({ status: "unreachable" }), redeem }, snapshot: async () => ({ friends: { groups: [] } }) } as unknown as Peer;
    const failing = createJoinInviteSource(peer, { resourceId: "wall", storage: { getItem: () => null, setItem: () => { throw new Error("full"); } } });
    await expect((await failing.inspect(text))!.join({ befriend: false })).rejects.toThrow();
  });

  it("rechecks the authority on join and does not befriend an existing friend", async () => {
    const { source, redeem, addFriend, snapshot } = setup();
    snapshot.mockResolvedValue({ friends: { groups: [{ friends: [{ person: { id: friendKey } }] }] } } as never);
    const preview = await source.inspect(text);
    expect(preview?.friend).toBe(true);
    redeem.mockResolvedValue({ status: "revoked" });
    expect(await preview!.join({ befriend: true })).toEqual({ status: "revoked" });
    expect(addFriend).not.toHaveBeenCalled();
  });

  it.each(["refused", "throws"] as const)("keeps the join but reports a friend request that %s", async failure => {
    const { source, addFriend } = setup();
    if (failure === "refused") addFriend.mockResolvedValueOnce({ ok: false, reason: "refused", detail: code });
    else addFriend.mockRejectedValueOnce(new Error(code));
    const result = await (await source.inspect(text))!.join({ befriend: true });
    expect(result).toEqual({ status: "joined", role: "member", friendRequestFailed: true });
    expect(JSON.stringify(result)).not.toContain(code);
  });

  it("reports failed cleanup without losing the join or skipping the friend request", async () => {
    const addFriend = vi.fn(async () => ({ ok: true as const }));
    const peer = {
      invites: {
        inspect: async () => ({ status: "available", role: "viewer", bound: false }),
        redeem: async () => ({ status: "joined", role: "viewer" }),
      },
      snapshot: async () => ({ friends: { groups: [] } }), addFriend,
    } as unknown as Peer;
    const source = createJoinInviteSource(peer, { resourceId: "wall", storage: {
      getItem: () => JSON.stringify([text]), setItem: () => { throw new Error(code); },
    } });
    const result = await (await source.inspect(text))!.join({ befriend: true });
    expect(result).toEqual({ status: "joined", role: "viewer", storageCleanupFailed: true });
    expect(JSON.stringify(result)).not.toContain(code);
    expect(addFriend).toHaveBeenCalledExactlyOnceWith(friendKey);
  });
});
