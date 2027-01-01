import { describe, expect, it, vi } from "vitest";
import { createMemoryDeviceOpStore } from "../../../devices/memory.js";
import { createGenesis } from "../../../devices/statement.js";
import { setLogSink } from "../../../log.js";
import type { Peer } from "../../../peer/api.js";
import { decodeWire, encodeWire } from "../../../peer/core/relay/session.js";
import type { InviteResult } from "../../../peer/invites.js";
import { shareFragment } from "../../../share/codec.js";
import { cast, castSigner } from "../../../testing/peer/cast.js";
import { buildAddressWorld } from "../../../testing/peer/world.js";
import { createJoinInviteSource } from "./join-invite-source.js";

const authority = cast.nancy.key;
const code = "secret_invite_12345";
const text = shareFragment({
  kind: "invite", nodeId: authority, resourceId: "wall", code,
  relayHints: [cast.agnes.key], title: "the wall", inviter: { name: "nancy", key: authority },
});

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => { values.set(key, value); }),
  };
}

describe("peer invite source", () => {
  it.each(["joined", "revoked"] as const)("previews locally, then sends a signed redeem and reports %s", async status => {
    const sluggo = castSigner("sluggo");
    const genesis = await createGenesis(sluggo);
    const ops = createMemoryDeviceOpStore();
    await ops.put(sluggo.key, [genesis]);
    const world = buildAddressWorld(["sluggo"], undefined, undefined, () => ({ devices: { identity: sluggo.key, ops } }));
    const wire = world.network.tap();
    const peer = world.peers.sluggo;
    const store = storage();
    const source = createJoinInviteSource(peer, { resourceId: "wall", storage: store });
    const received: unknown[] = [];
    const logs: string[] = [];
    setLogSink((_level, line) => logs.push(line));
    const stop = world.network.transportFor(authority).onStream(async (from, stream) => {
      try {
        for await (const frame of stream.frames()) {
          const request = decodeWire(frame);
          if (request?.type !== "invite-request") break;
          received.push({ from, request });
          await stream.send(encodeWire({
            type: "invite-reply", v: 1, requestId: request.requestId, resourceId: request.resourceId,
            status: request.op === "inspect" ? "unavailable" : status,
            ...(request.op === "redeem" && status === "joined" ? { role: "viewer" } : {}),
            bound: false,
          }));
          break;
        }
      } finally { stream.close(); }
    });
    try {
      const preview = await source.inspect(text);
      expect(preview).toMatchObject({ resource: "the wall", inviter: { id: authority, name: "nancy" } });
      expect(preview).not.toHaveProperty("role");
      expect(preview).not.toHaveProperty("status");
      expect(wire).toEqual([]);
      expect(store.getItem).not.toHaveBeenCalled();
      expect(store.setItem).not.toHaveBeenCalled();
      expect(await peer.apps.list()).toMatchObject({ ok: true, value: [] });

      expect(await preview!.join({ befriend: false })).toEqual(status === "joined" ? { status, role: "viewer" } : { status });
      expect(received).toEqual([{ from: sluggo.key, request: expect.objectContaining({
        op: "redeem", resourceId: "wall", code, authority: [genesis],
      }) }]);
      expect(await peer.apps.list()).toMatchObject({
        ok: true, value: status === "joined" ? [expect.objectContaining({ id: "wall" })] : [],
      });
      expect((await peer.snapshot()).friends.groups.flatMap(group => group.friends)).toEqual([]);
      expect(logs.join("\n")).not.toContain(code);
      expect(logs.join("\n")).not.toContain(text);
    } finally {
      stop();
      await peer.close();
      setLogSink(undefined);
    }
  });

  it("uses the invite target when the host app is not specified", async () => {
    const redeem = vi.fn(async (): Promise<InviteResult> => ({ status: "joined", role: "member" }));
    const peer = { invites: { redeem } } as unknown as Peer;
    const source = createJoinInviteSource(peer, { storage: storage() });
    expect(await (await source.inspect(text))!.join({ befriend: false })).toEqual({ status: "joined", role: "member" });
    expect(redeem).toHaveBeenCalledExactlyOnceWith({ authority, resource: "wall", code });
  });

  it.each(["skein", undefined])("blocks wrong-app links with title %s and rejects malformed text", async title => {
    const inspect = vi.fn();
    const redeem = vi.fn();
    const peer = { invites: { inspect, redeem } } as unknown as Peer;
    const source = createJoinInviteSource(peer, { resourceId: "wall" });
    const wrong = shareFragment({ kind: "invite", nodeId: authority, resourceId: "other", code, title });
    const preview = await source.inspect(wrong);
    expect(preview).toMatchObject({ otherApp: true, otherAppName: title });
    expect(await preview!.join({ befriend: false })).toBe(false);
    expect(await source.inspect("not an invite")).toBeNull();
    expect(inspect).not.toHaveBeenCalled();
    expect(redeem).not.toHaveBeenCalled();
  });

  it("saves only after Join when unreachable and never claims waiting if storage fails", async () => {
    const redeem = vi.fn(async (): Promise<InviteResult> => ({ status: "unreachable" }));
    const peer = { invites: { redeem } } as unknown as Peer;
    const store = storage();
    const source = createJoinInviteSource(peer, { resourceId: "wall", storage: store });
    const preview = await source.inspect(text);
    expect(store.setItem).not.toHaveBeenCalled();
    expect(await preview!.join({ befriend: false })).toBe("waiting");
    expect(store.setItem).toHaveBeenCalledExactlyOnceWith("haruspex.waiting-invites", JSON.stringify([text]));
    store.setItem.mockImplementationOnce(() => { throw new Error("full"); });
    await expect(preview!.join({ befriend: false })).rejects.toThrow("full");
  });

  it("reports failed cleanup without losing the join", async () => {
    const peer = { invites: { redeem: async () => ({ status: "joined", role: "viewer" }) } } as unknown as Peer;
    const source = createJoinInviteSource(peer, { resourceId: "wall", storage: {
      getItem: () => JSON.stringify([text]), setItem: () => { throw new Error(code); },
    } });
    const result = await (await source.inspect(text))!.join({ befriend: false });
    expect(result).toEqual({ status: "joined", role: "viewer", storageCleanupFailed: true });
    expect(JSON.stringify(result)).not.toContain(code);
  });
});
