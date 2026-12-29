import "fake-indexeddb/auto";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createMemoryDeviceOpStore } from "../devices/memory.js";
import { deriveDeviceSet } from "../devices/replay/index.js";
import { createAddKey, createGenesis, createRemoveKey } from "../devices/statement.js";
import { createPeerCore } from "../peer/core/core.js";
import { peerCoreSnapshot } from "../peer/core/ids.js";
import type { SyncFinding } from "./handler.js";
import { encodeMessageWithRegistry } from "../protocol/codec.js";
import { friendEdgeSchema } from "../record/friend-edge.js";
import { UnixMillisSchema } from "../social/core/primitives.js";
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
import { DEVICE_SYNC_FEATURE, SYNC_MESSAGE_KINDS } from "./messages.js";
import { profileFields } from "./records.js";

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
