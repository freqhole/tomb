import { expect, it } from "vitest";
import { peerCoreSnapshot } from "../peer/core/ids.js";
import { decodeMessageWithRegistry, decodeWithRegistry, encodeMessageWithRegistry } from "../protocol/codec.js";
import { createMemorySocialStore } from "../social/store/memory.js";
import { cast } from "../testing/peer/cast.js";
import { createManualClock } from "../testing/peer/clock.js";
import { createLoopbackNetwork } from "../testing/peer/loopback.js";
import type { SyncRecord } from "./merge.js";
import { DEVICE_SYNC_FEATURE, SYNC_MESSAGE_KINDS, syncKinds, syncMessageKinds, type SyncMessage } from "./messages.js";
import { parseSyncRecord } from "./records.js";
import { offersSync, syncSession, type Hello } from "./session.js";
import { createSyncStore } from "./store.js";

const { nancy, sluggo, irma } = { nancy: cast.nancy.key, sluggo: cast.sluggo.key, irma: cast.irma.key };
const store = (device: typeof nancy, clock = createManualClock()) =>
  createSyncStore(createMemorySocialStore(peerCoreSnapshot(nancy)), clock, nancy, device);
const hello = (version: number): Hello => ({
  type: "hello", v: 1, nodeId: sluggo, capabilities: { browse: "knock", features: { [DEVICE_SYNC_FEATURE]: version } },
});

async function written(device: typeof nancy, clock = createManualClock()): Promise<SyncRecord> {
  return store(device, clock).writeActivity({ lastActiveAt: clock.now(), app: { name: "spume", version: "1.4.0" }, platform: "desktop" });
}

it("keeps a replayed activity record once, and a newer write over an older one", async () => {
  const clock = createManualClock();
  const own = store(sluggo, clock);
  const older = await own.writeActivity({ lastActiveAt: clock.now(), app: null, platform: "web" });
  clock.advance(60_000);
  const newer = await own.writeActivity({ lastActiveAt: clock.now(), app: null, platform: "web" });
  const held = store(nancy, clock);

  expect((await held.apply([older], sluggo, syncKinds(2))).accepted).toHaveLength(1);
  expect(await held.apply([older], sluggo, syncKinds(2))).toMatchObject({ accepted: [], notOwn: [] });
  expect((await held.apply([newer], sluggo, syncKinds(2))).accepted).toHaveLength(1);
  expect(await held.apply([older], sluggo, syncKinds(2))).toMatchObject({ accepted: [], notOwn: [] });
  expect((await held.activity()).get(sluggo)).toEqual({ lastActiveAt: clock.now(), app: null, platform: "web" });
});

it("takes an activity record only from the device it describes, and only at version 2", async () => {
  const record = await written(sluggo);
  const held = store(nancy);

  expect(await held.apply([record], irma, syncKinds(2))).toMatchObject({
    accepted: [], ignored: 1, notOwn: [{ kind: "device_activity", id: sluggo }],
  });
  expect(await held.apply([record], sluggo, syncKinds(1))).toMatchObject({ accepted: [], ignored: 1, notOwn: [] });
  expect((await held.activity()).size).toBe(0);
});

it("rejects activity records outside the strict schema", async () => {
  const { kind, record } = await written(sluggo);
  const variant = (change: Record<string, unknown>) => parseSyncRecord({ kind, record: { ...record, ...change } });

  expect(variant({})).toBeDefined();
  expect(variant({ battery: 40 })).toBeUndefined();
  expect(variant({ platform: "toaster" })).toBeUndefined();
  expect(variant({ app: { name: "spume", version: "1.4" } })).toBeUndefined();
  expect(variant({ app: { name: "x".repeat(65), version: "1.4.0" } })).toBeUndefined();
  expect(variant({ app: { name: "spume", version: "1.4.0", build: 7 } })).toBeUndefined();
  expect(variant({ lastActiveAt: -1 })).toBeUndefined();
  expect(variant({ id: irma })).toBeUndefined();
});

it("describes device_activity only in the version 2 messages", () => {
  const summary = {
    type: "haruspex:sync-summary", v: 1, identity: nancy, page: 0, items: [{ kind: "device_activity", id: sluggo, hlc: "" }],
  };
  expect(decodeWithRegistry(summary, syncMessageKinds(2))).toMatchObject({ kind: "message" });
  expect(() => decodeWithRegistry(summary, SYNC_MESSAGE_KINDS)).toThrow();
  expect(offersSync(hello(1))).toBe(true);
  expect(offersSync(hello(2))).toBe(true);
});

it.each([
  { version: 1, offered: [] },
  { version: 2, offered: [{ kind: "device_activity", id: nancy }] },
])("offers its activity entry to a version $version dialer only from version 2", async ({ version, offered }) => {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const answerer = store(nancy, clock);
  await answerer.writeActivity({ lastActiveAt: clock.now(), app: null, platform: "web" });
  const answered = new Promise<void>((resolve) => {
    network.transportFor(nancy).onStream((_from, stream) => {
      const frames = stream.frames()[Symbol.asyncIterator]();
      void frames.next().then(() => syncSession({
        identity: nancy, self: nancy, allowed: async () => true, list: () => answerer.list(),
        apply: (records, kinds) => answerer.apply(records, sluggo, kinds),
        operations: async () => [], admitOperations: async () => {}, skew: () => {},
      }, stream, frames).answer(hello(version))).catch(() => undefined).finally(resolve);
    });
  });
  const dialed = await network.transportFor(sluggo).dial(nancy);
  if (!dialed.ok) throw new Error("could not dial");
  const { stream } = dialed;
  const frames = stream.frames()[Symbol.asyncIterator]();
  const registry = syncMessageKinds(version);
  const send = (message: Hello | SyncMessage) => stream.send(encodeMessageWithRegistry({ kind: "core", message }, registry));
  const read = async () => {
    const next = await frames.next();
    if (next.done) throw new Error("closed early");
    const decoded = decodeMessageWithRegistry(next.value, registry);
    if (decoded.kind !== "message" || decoded.message.kind !== "core") throw new Error("not a sync message");
    return decoded.message.message;
  };

  await send(hello(version));
  expect(await read()).toMatchObject({ type: "hello-ok" });
  await send({ type: "haruspex:sync-ops", v: 1, ops: [] });
  await send({ type: "haruspex:sync-summary", v: 1, identity: nancy, page: 0, items: [], more: false });
  expect(await read()).toMatchObject({ type: "haruspex:sync-ops" });
  const summary = await read();
  stream.close();
  await answered;

  expect(summary).toMatchObject({ type: "haruspex:sync-summary" });
  expect("items" in summary && summary.items.map(({ kind, id }) => ({ kind, id }))).toEqual(offered);
});
