import { describe, expect, it, vi } from "vitest";
import { createMemoryDeviceOpStore } from "../../../devices/memory.js";
import type { DeviceLimits, DeviceOp } from "../../../devices/ops.js";
import { createAddKey, createGenesis } from "../../../devices/statement.js";
import { DEFAULT_DEVICE_LIMITS } from "../../../devices/store.js";
import { ed25519Signer } from "../../../identity/ed25519.js";
import type { Signer } from "../../../identity/signing.js";
import { refreshLogFilters, setLogSink, shortId } from "../../../log.js";
import type { FriendRequestMessage } from "../../../protocol/messages.js";
import type { FriendEdgeRecord } from "../../../record/friend-edge.js";
import { UnixMillisSchema } from "../../../social/core/primitives.js";
import { statementBytes } from "../../../social/request/origin.js";
import { createSeqIds } from "../../../testing/peer/cast.js";
import { createManualClock } from "../../../testing/peer/clock.js";
import { createLoopbackNetwork } from "../../../testing/peer/loopback.js";
import { CoreContext } from "../context.js";
import { createPeerCoreStore } from "../ids.js";
import { bindingFor } from "../proof.js";
import { createTrace } from "../trace.js";
import { dialDevice } from "./dial.js";
import { createStrangerAuthority, STRANGER_AUTHORITY_LIMITS } from "./stranger.js";

const signer = (n: number) => ed25519Signer(new Uint8Array(32).map((_, i) => i === 0 ? n & 255 : i === 1 ? (n >> 8) + 1 : 7));
const op = (id: string) => ({ id }) as DeviceOp;

describe("stranger authority cache", () => {
  it("keeps at most the identity limit, evicting the oldest", () => {
    const clock = createManualClock();
    const cache = createStrangerAuthority(clock, { identities: 2, ops: 4, ttlMs: 1_000 });
    const [a, b, c] = [1, 2, 3].map((n) => signer(n).key);
    cache.hold(a, [op("1")]);
    cache.hold(b, [op("2")]);
    cache.hold(c, [op("3")]);
    expect([cache.size(), cache.list(a), cache.list(c)]).toEqual([2, [], [op("3")]]);
  });

  it("refuses ops past the per-identity limit and dedupes by id", () => {
    const cache = createStrangerAuthority(createManualClock(), { identities: 2, ops: 2, ttlMs: 1_000 });
    const a = signer(1).key;
    expect(cache.hold(a, [op("1"), op("2")])).toBe(true);
    expect(cache.hold(a, [op("2")])).toBe(true);
    expect(cache.hold(a, [op("3")])).toBe(false);
    expect(cache.list(a)).toEqual([op("1"), op("2")]);
  });

  it("expires an entry by the injected clock from when it was first held", () => {
    const clock = createManualClock();
    const cache = createStrangerAuthority(clock, STRANGER_AUTHORITY_LIMITS);
    const a = signer(1).key;
    cache.hold(a, [op("1")]);
    clock.advance(STRANGER_AUTHORITY_LIMITS.ttlMs - 1);
    cache.hold(a, [op("2")]);
    expect(cache.list(a)).toHaveLength(2);
    clock.advance(1);
    expect([cache.list(a), cache.take(a)]).toEqual([[], []]);
  });
});

describe("stranger authority in the peer core", () => {
  const own = signer(9_000);

  function context(limits?: DeviceLimits) {
    const clock = createManualClock();
    const ops = createMemoryDeviceOpStore();
    const ctx = new CoreContext({
      identity: { key: own.key, card: { displayName: "own", bio: "" } },
      store: createPeerCoreStore(own.key),
      transport: createLoopbackNetwork({ clock }).transportFor(own.key),
      signer: own, clock, ids: createSeqIds("stranger"),
      devices: { identity: own.key, ops, limits },
    }, createTrace(clock));
    return { ctx, clock, ops };
  }

  async function throwaway(n: number) {
    const identity = signer(n);
    const device = signer(n + 5_000);
    const genesis = await createGenesis(identity);
    const added = await createAddKey(identity.key, identity, device, [genesis.id], UnixMillisSchema.parse(0));
    return { identity, device, authority: [genesis, added] };
  }

  async function statement(ctx: CoreContext, from: Signer, device: Signer, id: string, authority?: readonly DeviceOp[]) {
    const request: FriendRequestMessage = {
      type: "friend-request", v: 1, fromNodeId: from.key, fromUsername: "throwaway", requestId: id,
    };
    const binding = bindingFor(from.key, own.key, request, ctx.clock.now())!;
    const proof = { ...await device.sign(statementBytes(binding)), by: device.key };
    return ctx.verifyOrigin(proof, binding, authority, device.key);
  }

  it("many throwaway identities do not grow the device op store", { timeout: 30_000 }, async () => {
    const { ctx, ops } = context();
    for (let n = 0; n < STRANGER_AUTHORITY_LIMITS.identities + 8; n++) {
      const { identity, device, authority } = await throwaway(n);
      expect(await statement(ctx, identity, device, `r${n}`, authority)).not.toBeNull();
    }
    expect([await ops.identities(), ctx.devices!.strangers.size()]).toEqual([[], STRANGER_AUTHORITY_LIMITS.identities]);
  });

  it("a stranger's proven authority verifies a later statement only during its window", async () => {
    const { ctx, clock } = context();
    const { identity, device, authority } = await throwaway(1);
    expect(await statement(ctx, identity, device, "first", authority)).not.toBeNull();
    expect(await statement(ctx, identity, device, "second")).not.toBeNull();
    clock.advance(STRANGER_AUTHORITY_LIMITS.ttlMs);
    expect(await statement(ctx, identity, device, "third")).toBeNull();
  });

  it("an accepted request moves the cached ops into the store", async () => {
    const { ctx, ops } = context();
    const { identity, device, authority } = await throwaway(1);
    await statement(ctx, identity, device, "first", authority);
    await ctx.devices!.adopt(identity.key);
    expect(await ops.identities()).toEqual([]);
    const snapshot = await ctx.readSender(identity.key);
    const edge = { peer_key: identity.key, status: "accepted", deleted_at: null } as unknown as FriendEdgeRecord;
    vi.spyOn(ctx, "readSender").mockResolvedValue({ ...snapshot, edges: [edge] });
    await ctx.devices!.adopt(identity.key);
    expect([await ops.identities(), (await ops.list(identity.key)).map(({ id }) => id)])
      .toEqual([[identity.key], authority.map(({ id }) => id)]);
    expect(ctx.devices!.strangers.list(identity.key)).toEqual([]);
  });

  it("adoption enforces the store quota and reports the number of refused operations", async () => {
    const { ctx, ops } = context({ ...DEFAULT_DEVICE_LIMITS, addsPerSigner: 0 });
    const { identity, device, authority } = await throwaway(1);
    expect(await statement(ctx, identity, device, "cached", authority)).not.toBeNull();
    const snapshot = await ctx.readSender(identity.key);
    const edge = { peer_key: identity.key, status: "accepted", deleted_at: null } as unknown as FriendEdgeRecord;
    vi.spyOn(ctx, "readSender").mockResolvedValue({ ...snapshot, edges: [edge] });
    const finding = vi.spyOn(ctx, "emergent");
    await ctx.devices!.adopt(identity.key);
    expect(await ops.list(identity.key)).toEqual([authority[0]]);
    expect(finding).toHaveBeenCalledWith("device_ops_over_quota", "1 device operations were over quota", identity.key);
    expect(await statement(ctx, identity, device, "not-admitted", authority)).toBeNull();
  });
});

describe("per-friend dial count", () => {
  it("counts each dial under its explicit identity and starts over at the minute boundary", async () => {
    const clock = createManualClock();
    const own = signer(9_100);
    const ctx = new CoreContext({
      identity: { key: own.key, card: { displayName: "own", bio: "" } },
      store: createPeerCoreStore(own.key),
      transport: createLoopbackNetwork({ clock }).transportFor(own.key),
      signer: own, clock, ids: createSeqIds("dial"),
    }, createTrace(clock));
    const [friend, laptop, phone, stranger] = [1, 2, 3, 4].map((n) => signer(n).key);
    const sink = vi.fn();
    vi.stubGlobal("window", { location: { search: "?log=peer.core.dial=info" } });
    refreshLogFilters();
    setLogSink(sink);
    try {
      const boundary = 60_000 - clock.now() % 60_000;
      clock.advance(boundary - 1);
      await ctx.dial(friend);
      await dialDevice(ctx, friend, laptop);
      await ctx.dial(stranger);
      await dialDevice(ctx, friend, phone);
      await ctx.dial(laptop); // an unattributed dial must not inherit the earlier association.
      clock.advance(1);
      await dialDevice(ctx, friend, phone);

      const line = (peer: string | undefined, attempt: number) =>
        ["info", `[hx peer.core.dial.count] connection attempts to this friend this minute ${JSON.stringify({ attempt, peer })}`];
      expect(sink.mock.calls).toEqual([
        line(shortId(friend), 1), line(shortId(friend), 2), line(shortId(stranger), 1),
        line(shortId(friend), 3), line(shortId(laptop), 1), line(shortId(friend), 1),
      ]);
    } finally {
      setLogSink(undefined);
      vi.unstubAllGlobals();
      refreshLogFilters();
    }
  });
});
