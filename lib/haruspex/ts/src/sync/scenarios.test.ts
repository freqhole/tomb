import "fake-indexeddb/auto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createMemoryDeviceOpStore } from "../devices/memory.js";
import { deriveDeviceSet } from "../devices/replay/index.js";
import { createAddKey, createGenesis, createRemoveKey } from "../devices/statement.js";
import { createPeerCore } from "../peer/core/core.js";
import { peerCoreSnapshot } from "../peer/core/ids.js";
import { writeJoinedApp } from "../peer/core/joined-apps.js";
import { JOINED_APP_KIND } from "../peer/joined-apps/schema.js";
import type { SyncFinding } from "./handler.js";
import { decodeMessageWithRegistry, encodeMessageWithRegistry } from "../protocol/codec.js";
import { DEFAULT_RECORD_LIMITS } from "../record/extra.js";
import { friendEdgeSchema } from "../record/friend-edge.js";
import type { SocialStore } from "../social/core/contracts.js";
import { RecordIdSchema, UnixMillisSchema } from "../social/core/primitives.js";
import { createIndexedDbSocialStore } from "../social/store/idb.js";
import { createMemorySocialStore } from "../social/store/memory.js";
import { cast, castByKey, castAddressSigner, castSigner, createSeqIds } from "../testing/peer/cast.js";
import { createManualClock } from "../testing/peer/clock.js";
import type { DeclaredScenario } from "../testing/peer/declared.js";
import { createLoopbackNetwork } from "../testing/peer/loopback.js";
import { expectScenarioPasses, parseScenario, runScenario } from "../testing/peer/scenario.js";
import type { CastName, ScenarioEnv, ScenarioPeer, ScenarioView } from "../testing/peer/types.js";
import type { Stream, Transport } from "../transport/ports.js";
import { MAX_CLOCK_SKEW_MS } from "./hlc.js";
import { DEVICE_SYNC_FEATURE, DEVICE_SYNC_VERSION, SYNC_MESSAGE_KINDS, syncMessageKinds } from "./messages.js";
import { profileFields } from "./records.js";
import { createSyncStore } from "./store.js";

function castName(value: unknown): CastName {
  if (typeof value === "string" && Object.hasOwn(cast, value)) return value as CastName;
  throw new Error("unknown sync scenario peer");
}

function countMessages(transport: Transport, totals: Map<string, number>): Transport {
  function wrap(stream: Stream): Stream {
    return {
      ...stream,
      send(frame) {
        const { type } = JSON.parse(new TextDecoder().decode(frame)) as { type: string };
        if (type.startsWith("haruspex:sync-")) totals.set(type, (totals.get(type) ?? 0) + 1);
        return stream.send(frame);
      },
    };
  }
  return {
    ...transport,
    onStream: (handler) => transport.onStream((from, stream) => handler(from, wrap(stream))),
    async dial(peer) {
      const result = await transport.dial(peer);
      return result.ok ? { ...result, stream: wrap(result.stream) } : result;
    },
  };
}

async function buildSyncWorld(scenario: DeclaredScenario) {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const peers = {} as Record<CastName, ScenarioPeer>;
  const cores = new Map<CastName, ReturnType<typeof createPeerCore>>();
  const totals = new Map<string, number>();
  for (const name of scenario.cast) network.setOnline(cast[name].key, false);

  for (const name of scenario.cast) {
    const member = cast[name];
    const setup = scenario.peers?.[name]?.sync;
    const offset = setup?.clockAheadMs ?? 0;
    const selfClock = {
      now: () => UnixMillisSchema.parse(clock.now() + offset),
      schedule: (at: number, run: () => void) => clock.schedule(UnixMillisSchema.parse(at - offset), run),
    };
    const identity = cast[setup?.identity ?? name].key;
    const ops = createMemoryDeviceOpStore();
    const signer = castSigner(setup?.identity ?? name);
    const genesis = await createGenesis(signer);
    await ops.put(identity, [genesis, ...await Promise.all((setup?.members ?? []).filter((peer) =>
      castAddressSigner(peer as any).key !== identity).map((peer) => createAddKey(identity, signer, castAddressSigner(peer as any), [genesis.id], clock.now())))]);
    const { heads: built } = await deriveDeviceSet(identity, await ops.list(identity));
    const initial = peerCoreSnapshot(identity);
    const edges = Array.from({ length: setup?.edges ?? 0 }, (_, index) => friendEdgeSchema().parse({
      id: `edge-${index}`, rev: 0, updated_at: 0, created_at: 0, deleted_at: null, v: 1,
      peer_key: cast.fritzi.key, peer_key_status: "resolved", iroh_node_id: null,
      status: "accepted", direction: "outbound", alias: null, tags: [],
      card: { name: "private contact card" }, last_seen_at: 7, ext: { private: "local only" },
    }));
    const snapshot = { ...initial, edges };
    const store = setup?.idb ? createIndexedDbSocialStore(`sync-${scenario.name}-${name}`, snapshot)
      : createMemorySocialStore(snapshot);
    const transport = countMessages(network.transportFor(member.key), totals);
    const core = createPeerCore({
      identity: { key: identity, card: { displayName: "nancy", bio: "baseline" } },
      store, transport, clock: selfClock, signer: castSigner(name), ids: createSeqIds(name),
      presence: { audience: "nobody" },
      reachability: "open",
      agent: scenario.peers?.[name]?.agent,
      ...(setup ? { devices: { identity, ops }, sync: {
        siblings: setup.siblings?.map((sibling) => castAddressSigner(sibling as any).key), platform: setup.platform,
      } } : {}),
    });
    cores.set(name, core);
    const traceSkew: SyncFinding[] = [];
    core.trace((event) => { if (event.kind === "dropped" && event.sync) traceSkew.push(event.sync); });
    const showSkew = (sync: SyncFinding) => ({ ...sync, peer: castByKey(sync.peer)?.name });
    peers[name] = {
      name,
      restart: () => core.restart(),
      idle: () => core.idle(),
      async run(command, args) {
        try {
          switch (command) {
            case "setSyncProfile": await core.setSyncProfile(profileFields.parse(args)); break;
            case "sync":
              if (args.refused === true) await expect(core.refresh()).rejects.toThrow();
              else await core.refresh();
              break;
            case "undoSyncNotice": {
              const notice = (await core.listSyncNotices()).find(({ field }) => field === args.field);
              if (!notice) throw new Error("missing notice for field");
              await core.undoSyncNotice(notice.id);
              break;
            }
            case "addDevice": {
              const held = await ops.list(identity);
              const { heads } = await deriveDeviceSet(identity, held);
              const add = await createAddKey(identity, castSigner(name), castSigner(castName(args.peer)), heads, clock.now());
              if (args.forged === true) {
                const admission = await ops.add(identity, [{ ...add, signature: { ...add.signature, value: "AAAA" } }]);
                expect(admission.invalid).toEqual([add.id]);
              } else await ops.put(identity, [add]);
              break;
            }
            case "removeDevice": {
              // `stale` signs against the heads the world was built with, as a device that missed later ops would.
              const { heads } = args.stale === true ? { heads: built } : await deriveDeviceSet(identity, await ops.list(identity));
              const by = castSigner(args.by === undefined ? name : castName(args.by));
              await ops.put(identity, [await createRemoveKey(identity, by, cast[castName(args.peer)].key, heads, clock.now())]);
              break;
            }
            case "addFriend": {
              const result = await core.run({ kind: "addFriend", peer: cast[castName(args.peer)].key });
              if (!result.ok) throw new Error(result.detail);
              break;
            }
            case "setAlias":
            case "addTag":
            case "removeTag":
            case "remove": {
              const peer = cast[castName(args.peer)].key;
              const result = command === "remove" ? await core.run({ kind: "remove", peer })
                : command === "setAlias" ? await core.run({ kind: "setAlias", peer, alias: args.alias === null ? null : String(args.alias) })
                : await core.run({ kind: command, peer, tag: String(args.tag) });
              if (!result.ok) throw new Error(result.detail);
              break;
            }
            case "syncProbe": {
              const result = await transport.dial(cast[castName(args.peer)].key);
              if (!result.ok) throw new Error("sync probe could not dial");
              const { stream } = result;
              const frames = stream.frames()[Symbol.asyncIterator]();
              try {
                await stream.send(encodeMessageWithRegistry({
                  kind: "core", message: {
                    type: "hello", v: 1, nodeId: args.as === undefined ? member.key : cast[castName(args.as)].key,
                    capabilities: { browse: "knock", features: { [DEVICE_SYNC_FEATURE]: args.version === 2 ? 2 : 1 } },
                  },
                }, SYNC_MESSAGE_KINDS));
                const answer = await frames.next();
                if (args.records !== undefined && args.refused !== true) {
                  if (answer.done) throw new Error("sync probe was not accepted");
                  await stream.send(new TextEncoder().encode(JSON.stringify({ type: "haruspex:sync-records", v: 1, records: args.records })));
                  if ((await frames.next()).done) throw new Error("sync probe was not acknowledged");
                } else if (!answer.done) throw new Error("the stranger got a reply");
              } finally {
                stream.close();
                await frames.return?.();
              }
              break;
            }
            default: throw new Error(`unknown sync scenario command: ${command}`);
          }
          return { ok: true };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error) };
        }
      },
      async view(): Promise<ScenarioView> {
        const held = await core.read();
        const live = held.snapshot.edges.filter(({ deleted_at }) => deleted_at === null);
        const persistedOps = await ops.list(identity);
        const set = await deriveDeviceSet(identity, persistedOps);
        return {
          friends: live.map((edge) => ({
            peer: "fritzi", status: edge.status, name: edge.card?.name, alias: edge.alias,
            tags: edge.tags, lastSeen: edge.last_seen_at,
          })),
          requests: {
            incoming: held.snapshot.pendingRequests.map((row) => ({
              from: castByKey(row.from.key)?.name ?? row.from.key, status: row.status, expiresAt: row.expires_at ?? null,
            })),
            outgoing: held.snapshot.outboundRequests.map((row) => ({
              to: castByKey(row.to.key)?.name ?? row.to.key, status: row.status, expiresAt: row.expires_at ?? null,
            })),
          },
          audience: held.audience,
          findings: held.findings.map(({ code }) => code),
          sync: {
            profile: held.sync?.profile && { ...held.sync.profile },
            notices: held.sync?.notices.map((notice) => ({
              ...notice, origin: castByKey(notice.origin as typeof member.key)?.name ?? notice.origin,
            })),
            skew: held.findings.flatMap(({ sync }) => sync ? [showSkew(sync)] : []),
            traceSkew: traceSkew.map(showSkew),
            activeDevices: set.devices.filter(({ status }) => status === "active").map(({ key }) => castByKey(key)?.name ?? key),
            storedOps: persistedOps.length,
            wallBounded: held.sync && held.sync.wall <= selfClock.now() + MAX_CLOCK_SKEW_MS,
            edges: live.length,
            tombstones: held.snapshot.edges.length - live.length,
            messages: [...totals.values()].reduce((sum, count) => sum + count, 0),
            summaryPages: totals.get("haruspex:sync-summary") ?? 0,
            recordBatches: totals.get("haruspex:sync-records") ?? 0,
            activity: [...held.devices.activity ?? []].map(([key, entry]) =>
              ({ device: castByKey(key as typeof member.key)?.name ?? key, ...entry })),
          },
        };
      },
    };
  }
  await Promise.all([...cores.values()].map((core) => core.idle()));
  for (const name of scenario.cast) network.setOnline(cast[name].key, true);
  const env: ScenarioEnv = { clock, network, peers };
  return { env, close: () => Promise.all([...cores.values()].map((core) => core.close())) };
}

const directory = new URL("../../../rust/fixtures/scenarios/sync/", import.meta.url);

it("syncs both maximal joined routes to an active sibling and keeps the tombstone after reopening", async () => {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const identity = cast.nancy.key;
  const sibling = cast.sluggo.key;
  const signer = castSigner("nancy");
  const genesis = await createGenesis(signer);
  const add = await createAddKey(identity, signer, castSigner("sluggo"), [genesis.id], clock.now());
  const inactive = await createAddKey(identity, signer, castSigner("rollo"), [add.id], clock.now());
  const ops = createMemoryDeviceOpStore();
  await ops.put(identity, [genesis, add, inactive, await createRemoveKey(identity, signer, cast.rollo.key, [inactive.id], clock.now())]);
  const initial = peerCoreSnapshot(identity);
  const sourceStore = createMemorySocialStore(initial);
  const app = "🎵".repeat(256);
  const authorities = [cast.fritzi.key, `future-v1:${"ab".repeat(20_000)}`];
  const expected = authorities.map(authority => ({ authority, app, joined_at: clock.now() - 1, title: "wall" }));
  const tx = await sourceStore.begin();
  const rows = expected.map(value => ({
    id: RecordIdSchema.parse(`${value.authority}/${app}`), recordKind: JOINED_APP_KIND, version: 1, revision: 0,
    value, updatedAt: value.joined_at, deletedAt: null,
  }));
  for (const row of rows) await tx.compareExchangeOpaque(JOINED_APP_KIND, row.id, null, row, DEFAULT_RECORD_LIMITS);
  await tx.commit();
  const sourceSync = createSyncStore(sourceStore, clock, identity, identity);
  const [home] = rows;
  const stale = (await sourceSync.list()).find(({ record }) => record.id === home.id)!;
  expect(stale.record.hlc).toBe(`${String(home.updatedAt).padStart(16, "0")}:0000000000000000:${identity}`);
  const oldJoin = { ...stale, record: { ...stale.record, rev: Number.MAX_SAFE_INTEGER } };

  const open = (name: "nancy" | "sluggo", store: SocialStore) => createPeerCore({
    identity: { key: identity, card: { displayName: "nancy", bio: "baseline" } },
    store, transport: network.transportFor(cast[name].key),
    clock, signer: castSigner(name), ids: createSeqIds(name), presence: { audience: "nobody" }, reachability: "open",
    devices: { identity, ops }, sync: {},
  });
  async function probe(from: typeof identity, to: typeof identity, version: number, run: (
    send: (message: unknown) => Promise<void>, frames: AsyncIterator<Uint8Array>,
  ) => Promise<void>) {
    const dialed = await network.transportFor(from).dial(to);
    if (!dialed.ok) throw new Error("could not dial sync probe");
    const { stream } = dialed;
    const frames = stream.frames()[Symbol.asyncIterator]();
    const send = (message: unknown) => stream.send(new TextEncoder().encode(JSON.stringify(message)));
    try {
      await send({ type: "hello", v: 1, nodeId: from, capabilities: { browse: "knock", features: { [DEVICE_SYNC_FEATURE]: version } } });
      await run(send, frames);
    } finally {
      stream.close();
      await frames.return?.();
    }
  }
  async function read(frames: AsyncIterator<Uint8Array>, version: number) {
    const frame = await frames.next();
    if (frame.done) throw new Error("sync probe closed early");
    const decoded = decodeMessageWithRegistry(frame.value, syncMessageKinds(version));
    if (decoded.kind !== "message" || decoded.message.kind !== "core") throw new Error("invalid sync probe response");
    return decoded.message.message;
  }
  const push = (from: typeof identity, to: typeof identity, version: number, record: unknown) =>
    probe(from, to, version, async (send, frames) => {
      expect(await read(frames, version)).toMatchObject({ type: "hello-ok", capabilities: { features: { [DEVICE_SYNC_FEATURE]: DEVICE_SYNC_VERSION } } });
      await send({ type: "haruspex:sync-records", v: 1, records: [record], more: false });
      expect(await read(frames, version)).toMatchObject({ type: "haruspex:sync-skew", items: [] });
    });
  const view = async (peer: ReturnType<typeof open>, expected: unknown[]) => {
    const snapshot = await peer.read();
    expect(snapshot.access.joinedApps).toEqual(expected);
    expect(snapshot.access.appGrants).toEqual([]);
  };
  const inspect = async (store: SocialStore) => {
    const tx = await store.begin();
    try {
      return await tx.listOpaque(JOINED_APP_KIND, DEFAULT_RECORD_LIMITS);
    } finally {
      await tx.rollback();
    }
  };

  let source = open("nancy", sourceStore);
  let child: ReturnType<typeof open> | undefined;
  try {
    await source.idle();
    const version = 7;
    await push(sibling, identity, version, {
      ...stale, record: { ...stale.record, id: `${authorities[0]}/unnegotiated`, value: { ...expected[0], app: "unnegotiated" } },
    });
    await probe(sibling, identity, version, async (send, frames) => {
      expect(await read(frames, version)).toMatchObject({ type: "hello-ok" });
      await send({ type: "haruspex:sync-ops", v: 1, ops: [] });
      await send({ type: "haruspex:sync-summary", v: 1, identity, page: 0, items: [] });
      expect(await read(frames, version)).toMatchObject({ type: "haruspex:sync-ops" });
      const summary = await read(frames, version);
      expect(summary.type).toBe("haruspex:sync-summary");
      if (summary.type === "haruspex:sync-summary") expect(summary.items.some(({ kind }) => kind === JOINED_APP_KIND)).toBe(false);
      await send({ type: "haruspex:sync-records", v: 1, records: [] });
      expect(await read(frames, version)).toMatchObject({ type: "haruspex:sync-skew", items: [] });
      await send({ type: "haruspex:sync-want", v: 1, items: [] });
      expect(await read(frames, version)).toMatchObject({ type: "haruspex:sync-records", records: [] });
      await send({ type: "haruspex:sync-skew", v: 1, items: [] });
    });
    for (const device of [cast.fritzi.key, cast.rollo.key]) {
      await probe(device, identity, 8, async (_send, frames) => expect((await frames.next()).done).toBe(true));
    }
    await view(source, expected);

    const disk = (name: string) => createIndexedDbSocialStore(`joined-sync-${name}`, initial);
    const diskOne = disk("live-first");
    child = open("sluggo", diskOne);
    await child.refresh();
    await network.settle();
    await view(child, expected);
    expect(await inspect(diskOne)).toEqual(rows);

    expect(await source.access.removeJoinedApp(expected[0].authority, app)).toEqual({ ok: true });
    await source.idle();
    await network.settle();
    await view(child, expected.slice(1));
    const tombstone = (await sourceSync.list()).find(({ record }) => record.id === home.id)!;
    const removed = { ...home, updatedAt: clock.now(), deletedAt: clock.now(), value: null };
    expect(await inspect(diskOne)).toEqual([{ ...removed, revision: 1 }, rows[1]]);
    // keep automatic startup sync out of the explicitly ordered replay.
    await source.close();
    await child.close();
    child = open("sluggo", disk("live-first"));
    await push(identity, sibling, 8, oldJoin);
    await view(child, expected.slice(1));
    expect(await inspect(disk("live-first"))).toEqual([{ ...removed, revision: 1 }, rows[1]]);
    await child.close();
    child = open("sluggo", disk("tombstone-first"));
    await push(identity, sibling, 8, tombstone);
    await child.close();
    child = open("sluggo", disk("tombstone-first"));
    await push(identity, sibling, 8, oldJoin);
    await view(child, []);
    expect(await inspect(disk("tombstone-first"))).toEqual([removed]);
    const reopened = createSyncStore(disk("tombstone-first"), clock, identity, sibling);
    expect((await reopened.list()).find(({ record }) => record.id === home.id))
      .toEqual({ ...tombstone, record: { ...tombstone.record, rev: 0 } });

    expect(await writeJoinedApp({ clock, store: sourceStore }, expected[0].authority, app, true)).toBe(true);
    const rejoined = (await sourceSync.list()).find(({ record }) => record.id === home.id)!;
    expect(rejoined.record.hlc > tombstone.record.hlc).toBe(true);
    source = open("nancy", sourceStore);
    await child.refresh();
    await view(child, [{ authority: expected[0].authority, app, joined_at: clock.now() }, expected[1]]);
  } finally {
    await child?.close();
    await source.close();
  }
});

it("an own sibling that becomes suspended is refused on its next exchange", async () => {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const identity = cast.nancy.key;
  const genesis = await createGenesis(castSigner("nancy"));
  const history = [genesis, await createAddKey(identity, castSigner("nancy"), castSigner("sluggo"), [genesis.id], clock.now())];
  let suspended = false;
  const cores = await Promise.all((["nancy", "sluggo"] as const).map(async (name) => {
    const ops = createMemoryDeviceOpStore();
    await ops.put(identity, history);
    const derive: typeof deriveDeviceSet = async (ref, held) => {
      const set = await deriveDeviceSet(ref, held);
      return name === "nancy" && suspended ? {
        ...set, devices: set.devices.map((device) => device.key === cast.sluggo.key ? { ...device, status: "suspended" } : device),
      } : set;
    };
    const core = createPeerCore({
      identity: { key: identity, card: { displayName: "nancy", bio: "baseline" } },
      store: createMemorySocialStore(peerCoreSnapshot(identity)), transport: network.transportFor(cast[name].key),
      clock, signer: castSigner(name), ids: createSeqIds(name), presence: { audience: "nobody" }, reachability: "open",
      devices: { identity, ops, derive }, sync: { siblings: [cast[name === "nancy" ? "sluggo" : "nancy"].key] },
    });
    await core.idle();
    return core;
  }));
  const [laptop, phone] = cores;
  try {
    const bio = async () => (await laptop.read()).sync?.profile.bio;
    await phone.setSyncProfile({ bio: "from the phone" });
    await phone.refresh();
    await network.settle();
    expect(await bio()).toBe("from the phone");
    suspended = true;
    await phone.setSyncProfile({ bio: "after the conflict" });
    await expect(phone.refresh()).rejects.toThrow("device sync stream closed early");
    await network.settle();
    expect(await bio()).toBe("from the phone");
  } finally {
    await Promise.all(cores.map((core) => core.close()));
  }
});
describe("shared device sync scenarios", () => {
  for (const file of readdirSync(directory).filter((file) => file.endsWith(".json")).sort()) {
    it(file, { timeout: file === "partial-page-exchange.json" ? 15_000 : 5_000 }, async () => {
      const scenario = parseScenario(JSON.parse(readFileSync(new URL(file, directory), "utf8")));
      const world = await buildSyncWorld(scenario);
      try {
        expectScenarioPasses(await runScenario(scenario, world.env));
      } finally {
        await world.close();
      }
    });
  }
});
