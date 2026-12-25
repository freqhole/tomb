import { expect, it, vi } from "vitest";

import { createMemoryDeviceOpStore } from "../devices/memory.js";
import type { DeviceOp } from "../devices/ops.js";
import { deriveDeviceSet } from "../devices/replay/index.js";
import { createAddKey, createGenesis } from "../devices/statement.js";
import * as signatureVerification from "../identity/verify-signature.js";
import { peerCoreSnapshot } from "../peer/core/ids.js";
import { createMemorySocialStore } from "../social/store/memory.js";
import { cast, castSigner } from "../testing/peer/cast.js";
import { createManualClock } from "../testing/peer/clock.js";
import { createLoopbackNetwork } from "../testing/peer/loopback.js";
import { createSyncHandler } from "./handler.js";
import type { SessionPorts } from "./session.js";
import { createSyncStore } from "./store.js";

const received = vi.hoisted(() => ({ ops: [] as DeviceOp[] }));
vi.mock("./session.js", () => ({
  activeDevice: (set: Awaited<ReturnType<typeof deriveDeviceSet>>, identity: string, device: string) =>
    set.identity === identity && set.devices.some((entry) => entry.key === device && entry.status === "active"),
  syncSession: (port: SessionPorts) => ({
    dial: async () => { await port.admitOperations(received.ops); return true; },
  }),
}));

it("derives at most twice and reports operations dropped on either pass", async () => {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const signer = castSigner("nancy");
  const genesis = await createGenesis(signer);
  const sibling = await createAddKey(signer.key, signer, castSigner("sluggo"), [genesis.id], clock.now());
  const known = [genesis, sibling];
  received.ops = await Promise.all((["fritzi", "rollo", "butch"] as const).map((name) =>
    createAddKey(signer.key, signer, castSigner(name), [genesis.id], clock.now())));
  const ops = createMemoryDeviceOpStore();
  await ops.put(signer.key, known);
  const base = await deriveDeviceSet(signer.key, known);
  let passes = 0;
  const derive = async (_identity: typeof signer.key, history: readonly DeviceOp[]) => {
    if (history.length === known.length) return base;
    return { ...base, rejected: [{ id: received.ops[passes++].id, reason: "malformed" as const }] };
  };
  const rejected = vi.fn();
  const transport = network.transportFor(signer.key);
  network.transportFor(cast.sluggo.key).onStream(() => {});
  const store = createSyncStore(createMemorySocialStore(peerCoreSnapshot(signer.key)), clock, signer.key, signer.key);
  const handler = createSyncHandler({ identity: signer.key, ops, derive }, { siblings: [cast.sluggo.key] }, transport, clock, store, {
    finding: vi.fn(), refused: vi.fn(), ignored: vi.fn(), rejected, overQuota: vi.fn(), truncated: vi.fn(), applied: async () => {},
  });

  try {
    await handler.refresh();
    expect(passes).toBe(2);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(cast.sluggo.key, 2);
    expect((await ops.list(signer.key)).map(({ id }) => id)).toContain(received.ops[2].id);
  } finally {
    handler.close();
  }
});

it("reuses its default verifier across sync checks", async () => {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const signer = castSigner("nancy");
  const genesis = await createGenesis(signer);
  const sibling = await createAddKey(signer.key, signer, castSigner("sluggo"), [genesis.id], clock.now());
  const ops = createMemoryDeviceOpStore();
  await ops.put(signer.key, [genesis, sibling]);
  const verify = vi.spyOn(signatureVerification, "verifySignature");
  const transport = network.transportFor(signer.key);
  network.transportFor(cast.sluggo.key).onStream(() => {});
  const store = createSyncStore(createMemorySocialStore(peerCoreSnapshot(signer.key)), clock, signer.key, signer.key);
  const handler = createSyncHandler({ identity: signer.key, ops }, { siblings: [cast.sluggo.key] }, transport, clock, store, {
    finding: vi.fn(), refused: vi.fn(), ignored: vi.fn(), rejected: vi.fn(), overQuota: vi.fn(), truncated: vi.fn(), applied: async () => {},
  });
  received.ops = [];
  try {
    await handler.refresh();
    await handler.refresh();
    expect(verify).toHaveBeenCalledTimes(3);
  } finally {
    handler.close();
    verify.mockRestore();
  }
});
