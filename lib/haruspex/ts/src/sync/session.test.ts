import { expect, it } from "vitest";
import { peerCoreSnapshot } from "../peer/core/ids.js";
import { JOINED_APP_KIND } from "../peer/joined-apps/schema.js";
import { decodeMessageWithRegistry, encodeMessageWithRegistry } from "../protocol/codec.js";
import { createMemorySocialStore } from "../social/store/memory.js";
import { cast } from "../testing/peer/cast.js";
import { createManualClock } from "../testing/peer/clock.js";
import { createLoopbackNetwork } from "../testing/peer/loopback.js";
import { mergeRecord, stampLabels, type SyncRecord } from "./merge.js";
import { DEVICE_SYNC_FEATURE, syncKinds, syncMessageKinds, type SyncMessage } from "./messages.js";
import { parseSyncRecord } from "./records.js";
import { syncSession, type Hello } from "./session.js";
import { createSyncStore } from "./store.js";

const { nancy, sluggo, fritzi } = { nancy: cast.nancy.key, sluggo: cast.sluggo.key, fritzi: cast.fritzi.key };
const at = (wall: number) => `${String(wall).padStart(16, "0")}:0000000000000000:${sluggo}`;
const edge = (wall: number, tags: string[]) => parseSyncRecord({
  kind: "friend_edge",
  record: {
    id: "edge-0", v: 1, rev: 1, updated_at: wall, deleted_at: null, hlc: at(wall), origin: sluggo,
    peer_key: fritzi, peer_key_status: "resolved", status: "accepted", direction: "outbound",
    alias: "fritz", tags, created_at: 1700000000000,
  },
}) as SyncRecord;
const hello = (version: number): Hello => ({
  type: "hello", v: 1, nodeId: sluggo, capabilities: { browse: "knock", features: { [DEVICE_SYNC_FEATURE]: version } },
});

it.each([["inbox_entry_state", 6, "entry"], ["chat_mute", 7, "thread"],
  [JOINED_APP_KIND, 8, `future-v1:${"ab".repeat((65_536 - 12) / 2)}/a`], ["chat_clear", 9, "thread"]] as const)(
  "only negotiates %s items starting at version %i", (kind, version, id) => {
    const types = [
      { type: "haruspex:sync-summary", identity: nancy, page: 0, items: [{ kind, id, hlc: at(0) }] },
      { type: "haruspex:sync-want", items: [{ kind, id }] },
      { type: "haruspex:sync-skew", items: [{ kind, id, ahead: 86_400_001 }] },
    ] as const;
    for (const { type, ...body } of types) {
      const decode = (version: number, value: unknown) => syncMessageKinds(version).find(({ ty }) => ty === type)!.decode(value);
      expect(decode(version, { type, ...body })).toMatchObject({ type, ...body });
      expect(() => decode(version - 1, { type, ...body })).toThrow();
      expect(() => decode(9, { type, ...body, items: [{ ...body.items[0], id: id.length > 256 ? `${id}é` : "x".repeat(257) }] })).toThrow();
    }
  },
);

it("validates the v8 joined envelope and stored value separately", () => {
  const authority = `future-v1:${"ab".repeat(20_000)}`;
  const app = `${"🎵".repeat(254)}/a`;
  const value = { authority, app, joined_at: 0, title: "wall" };
  const kind = JOINED_APP_KIND;
  const record = { id: `${authority}/${app}`, v: 1, rev: 0, updated_at: 0, deleted_at: null, hlc: at(0), origin: sluggo, value };
  expect(parseSyncRecord({ kind, record })).toEqual({ kind, record });
  const tombstone = { ...record, deleted_at: 0, value: null };
  expect(parseSyncRecord({ kind, record: tombstone })).toEqual({ kind, record: tombstone });
  for (const bad of [
    { id: `${authority}/${"🎵".repeat(257)}` },
    { id: `${authority}/\uD800` },
    { id: record.id.replace("ab", "AB") },
    { value: { ...value, app: "other" } }, { value: { ...value, extra: true } },
    { value: { ...value, title: "x".repeat(65_536) } },
    { value: null }, { deleted_at: 0 }, { hlc: "" }, { origin: nancy }, { field_hlc: { title: at(0) } },
  ]) expect(parseSyncRecord({ kind, record: { ...record, ...bad } })).toBeUndefined();
});

it("holds a tolerant marker as one value and does not let expiry erase a later ignore", async () => {
  const clock = createManualClock();
  const held = createSyncStore(createMemorySocialStore(peerCoreSnapshot(nancy)), clock, nancy, nancy);
  const now = clock.now();
  const marker = {
    kind: "ignored_identity",
    record: { id: fritzi, v: 1, rev: 1, updated_at: now - 10, deleted_at: null,
      hlc: at(now - 10), origin: sluggo, future_field: { version: 2 } },
  } as const;
  expect((await held.apply([marker], sluggo, syncKinds(4))).accepted).toEqual([]);
  expect((await held.apply([marker], sluggo, syncKinds(5))).accepted).toEqual([marker]);
  expect(await held.isIgnored(fritzi, now - 11)).toBe(true);
  const [expired] = await held.pruneIgnored(now - 10, now);
  expect(expired.record).toMatchObject({ updated_at: now - 10, deleted_at: now });
  expect(await held.isIgnored(fritzi, now - 11)).toBe(false);
  const renewed = { ...marker, record: { ...marker.record, updated_at: now - 5, hlc: at(now - 5) } };
  expect(mergeRecord(renewed, expired, now)).toMatchObject({
    action: "merge", restamp: true,
    record: { kind: "ignored_identity", record: { updated_at: now - 5, deleted_at: null } },
  });
});

it("gives a version 2 sibling the edge without label clocks and merges its edit back", async () => {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const held = createSyncStore(createMemorySocialStore(peerCoreSnapshot(nancy)), clock, nancy, nancy);
  const now = clock.now();
  const clocked = stampLabels(undefined, edge(now - 2000, ["work", "school"]));
  expect(clocked.record).toHaveProperty("tag_hlc");
  expect((await held.apply([clocked], sluggo, syncKinds(3))).accepted).toHaveLength(1);

  let answered = Promise.resolve();
  network.transportFor(nancy).onStream((_from, stream) => {
    const frames = stream.frames()[Symbol.asyncIterator]();
    answered = frames.next().then(() => syncSession({
      identity: nancy, self: nancy, allowed: async () => true, list: () => held.list(),
      apply: (records, kinds) => held.apply(records, sluggo, kinds),
      operations: async () => [], admitOperations: async () => {}, skew: () => {},
    }, stream, frames).answer(hello(2)));
  });
  const session = async () => {
    const dialed = await network.transportFor(sluggo).dial(nancy);
    if (!dialed.ok) throw new Error("could not dial");
    const { stream } = dialed;
    const frames = stream.frames()[Symbol.asyncIterator]();
    const registry = syncMessageKinds(2);
    const send = (message: Hello | SyncMessage) => stream.send(encodeMessageWithRegistry({ kind: "core", message }, registry));
    const read = async () => {
      const next = await frames.next();
      if (next.done) throw new Error("closed early");
      const decoded = decodeMessageWithRegistry(next.value, registry);
      if (decoded.kind !== "message" || decoded.message.kind !== "core") throw new Error("not a sync message");
      return decoded.message.message;
    };
    await send(hello(2));
    expect(await read()).toMatchObject({ type: "hello-ok" });
    return { stream, send, read };
  };

  const pull = await session();
  await pull.send({ type: "haruspex:sync-ops", v: 1, ops: [] });
  await pull.send({ type: "haruspex:sync-summary", v: 1, identity: nancy, page: 0, items: [], more: false });
  expect(await pull.read()).toMatchObject({ type: "haruspex:sync-ops" });
  expect(await pull.read()).toMatchObject({ type: "haruspex:sync-summary" });
  await pull.send({ type: "haruspex:sync-records", v: 1, records: [], more: false });
  expect(await pull.read()).toMatchObject({ type: "haruspex:sync-skew" });
  await pull.send({ type: "haruspex:sync-want", v: 1, items: [{ kind: "friend_edge", id: "edge-0" }] });
  await pull.send({ type: "haruspex:sync-want", v: 1, items: [] });
  const records = await pull.read();
  await pull.send({ type: "haruspex:sync-skew", v: 1, items: [] });
  pull.stream.close();
  await answered;
  if (records.type !== "haruspex:sync-records") throw new Error(`expected records, got ${records.type}`);
  const received = (records.records[0] as SyncRecord).record;
  expect(received).toMatchObject({ tags: ["work", "school"], alias: "fritz" });
  expect(received).not.toHaveProperty("alias_hlc");
  expect(received).not.toHaveProperty("tag_hlc");

  const edit = await session();
  await edit.send({ type: "haruspex:sync-records", v: 1, records: [edge(now - 1000, ["work", "school", "gym"])], more: false });
  expect(await edit.read()).toMatchObject({ type: "haruspex:sync-skew" });
  edit.stream.close();
  await answered;
  const stored = (await held.list()).find((row) => row.kind === "friend_edge");
  expect(stored?.record).toMatchObject({ tags: ["work", "school", "gym"], alias: "fritz" });
});
