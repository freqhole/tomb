// builds a small world of peers on a loopback network and a manual clock, for tests. every peer
// holds items for its friends in a memory relay store and keeps its outcome outbox across restarts.

import type { PeerKey } from "../../identity/index.js";
import { createMemoryDeviceOpStore } from "../../devices/memory.js";
import { createMemoryKnockStore } from "../../knock/memory.js";
import type { KnockStore } from "../../knock/types.js";
import { assemblePeer, type PeerOptions } from "../../peer/assemble.js";
import type { PeerCore } from "../../peer/core/core.js";
import type { LocalPeer } from "../../peer/peer.js";
import type { OutboxFailure } from "../../peer/outbox.js";
import { peerCoreSnapshot } from "../../peer/core/ids.js";
import { writeChatHistory } from "../../peer/core/chat/records.js";
import type { TraceEvent } from "../../peer/trace.js";
import { createMemoryRelayStore } from "../../relay/memory.js";
import type { RelayStore } from "../../relay/ports.js";
import { createMemorySocialStore } from "../../social/store/memory.js";
import type { SocialSnapshot, SocialStore } from "../../social/core/contracts.js";
import type { Transport } from "../../transport/ports.js";
import { addressIdentity, cast, castAddressSigner, castByKey, createSeqIds } from "./cast.js";
import { createScenarioPeer } from "./adapter.js";
import { createBackupStash } from "./backup/adapter.js";
import type { SealedChatWorld } from "./chat/adapter.js";
import { createManualClock } from "./clock.js";
import type { PeerSetup } from "./declared.js";
import { createLoopbackNetwork } from "./loopback.js";
import { createProbe } from "./probe.js";
import { createFixtureResourceHost, hasResourceSetup } from "./resource-host.js";
import { seedBootstrap } from "../world/seed.js";
import { world as castWorld } from "../world/world.generated.js";
import { UnixMillisSchema } from "../../social/core/primitives.js";
import { settleScenario } from "./scenario.js";
import { DEFAULT_RECORD_LIMITS } from "../../record/extra.js";
import { RecordIdSchema } from "../../social/core/primitives.js";
import type { CastAddress, CastName, ScenarioEnv, ScenarioPeer } from "./types.js";

export const castDirectory = {
  nameOf: (key: PeerKey) => castByKey(key)?.name,
};

const MONTH_MS = 30 * 86_400_000;

function socialStore(name: CastName, setup: PeerSetup | undefined, create: (snapshot: SocialSnapshot) => SocialStore) {
  const snapshot = peerCoreSnapshot(cast[name].key);
  const voucher = setup?.acceptsVouchedBy;
  if (voucher === undefined) return create(snapshot);
  const { policy } = snapshot;
  const rule = { when: { type: "vouched_by", source: cast[voucher].key }, then: "accept" } as const;
  return create({
    ...snapshot,
    policy: { ...policy, accept: { ...policy.accept, rules: [rule, ...policy.accept.rules] } },
  });
}

/** a relay that gives every item a month more than its signed deadline, as a dishonest one could. */
function extendingExpiry(store: RelayStore): RelayStore {
  return {
    ...store,
    put: (item, policy) => store.put(
      { ...item, expiresAt: item.expiresAt + MONTH_MS as typeof item.expiresAt },
      // the faulty hub ignores its own hold limit too, so the copy outlives the signed deadline.
      { ...policy, maxTtlMs: Number.MAX_SAFE_INTEGER },
    ),
  };
}

export type SeededWorldOptions = {
  readonly seed?: string;
  readonly peerOptions?: (name: CastName) => Pick<PeerOptions, "profileDisclosure" | "chat">;
};
export type SeededWorld = Awaited<ReturnType<typeof buildSeededWorld>>;

export function buildWorld(names: readonly CastName[], options: SeededWorldOptions): ReturnType<typeof buildSeededWorld>;
// eslint-disable-next-line no-redeclare
export function buildWorld(
  names: readonly CastName[],
  wrap?: (transport: Transport, name: CastName) => Transport,
  setups?: Readonly<Partial<Record<CastName, PeerSetup>>>,
): ReturnType<typeof buildAddressWorld<CastName>>;
// eslint-disable-next-line no-redeclare
export function buildWorld(
  names: readonly CastName[],
  wrapOrOptions?: ((transport: Transport, name: CastName) => Transport) | SeededWorldOptions,
  setups?: Readonly<Partial<Record<CastName, PeerSetup>>>,
) {
  return typeof wrapOrOptions === "object"
    ? buildSeededWorld(names, wrapOrOptions)
    : buildAddressWorld<CastName>(names, wrapOrOptions, setups);
}

async function buildSeededWorld(names: readonly CastName[], options: SeededWorldOptions) {
  const seeds: Readonly<Record<string, { readonly now: number; readonly offline: readonly string[] }>> = castWorld.seeds;
  const seed = options.seed === undefined ? undefined : seeds[options.seed];
  if (options.seed !== undefined && !seed) throw new Error(`unknown world seed: ${options.seed}`);
  const clock = createManualClock(seed ? UnixMillisSchema.parse(seed.now - 5 * 60_000) : undefined);
  const network = createLoopbackNetwork({ clock });
  const peers = {} as Record<CastName, LocalPeer>;
  try {
    for (const name of names) {
      const peerOptions = options.peerOptions?.(name);
      const ports = seedBootstrap(castWorld, name, {
        clock, ids: createSeqIds(name), storage: "memory",
        transport: () => network.transportFor(cast[name].key),
        profileDisclosure: peerOptions?.profileDisclosure,
        chat: () => peerOptions?.chat,
      }, options.seed);
      const material = await ports.store.find();
      if (!material) throw new Error(`missing seed material: ${name}`);
      peers[name] = await ports.start(material);
    }
    const backupStash = createBackupStash();
    const adapters = Object.fromEntries(names.map(name => [name, createScenarioPeer(name, peers[name], backupStash)])) as Record<CastName, ScenarioPeer<CastName>>;
    const env: ScenarioEnv<CastName> = { peers: adapters, clock, network };
    await settleScenario(env);
    for (const name of seed?.offline ?? []) {
      const peer = peers[name as CastName];
      if (peer) network.setOnline(peer.key, false);
    }
    if (seed) {
      clock.advance(5 * 60_000);
      await settleScenario(env);
    }
    return { clock, network, peers, adapters, env };
  } catch (error) {
    await Promise.all(Object.values(peers).map(peer => peer.close()));
    throw error;
  }
}

export function buildAddressWorld<Name extends CastAddress>(
  names: readonly Name[],
  wrap?: (transport: Transport, name: Name) => Transport,
  setups?: Readonly<Partial<Record<Name, PeerSetup>>>,
  peerOptions?: (name: Name) => Pick<PeerOptions, "devices" | "sync" | "profileDisclosure" | "versionPolicy" | "notify" | "notifyPolicy" | "knockStore" | "extensions" | "unlisted" | "adminAuthority" | "chat" | "chatReader" | "wipe">,
  chatWorld?: SealedChatWorld,
  createStore: (snapshot: SocialSnapshot) => SocialStore = createMemorySocialStore,
) {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const disclosedApps = new Map(names.map(name => [
    addressIdentity(name),
    [...new Set(names.filter(other => addressIdentity(other) === addressIdentity(name))
      .flatMap(other => setups?.[other]?.disclosedApps ?? []))],
  ]));
  const stores = Object.fromEntries(names.map((name) => {
    const store = socialStore(addressIdentity(name), setups?.[name], createStore);
    if (![...disclosedApps.values()].some(apps => apps.length > 0)) return [name, store];
    const seeded = (async () => {
      const tx = await store.begin();
      try {
        const ownApps = disclosedApps.get(addressIdentity(name)) ?? [];
        if (ownApps.length) {
          const id = RecordIdSchema.parse("own_ext");
          await tx.compareExchangeOpaque("peer_core_own_ext", id, null, {
            recordKind: "peer_core_own_ext", id, revision: 0,
            updatedAt: clock.now(), deletedAt: null, version: 1,
            value: Object.fromEntries(ownApps.map(app => [app, { v: 1 }])),
          }, DEFAULT_RECORD_LIMITS);
        }
        await tx.commit();
      } catch (error) {
        await tx.rollback();
        throw error;
      }
    })();
    return [name, { ...store, begin: async () => { await seeded; return store.begin(); } }];
  }));
  const dials = Object.fromEntries(names.map((name) => [name, [] as string[]])) as Record<Name, string[]>;
  const held = Object.fromEntries(names.map((name) => [name, createMemoryRelayStore()])) as Record<Name, RelayStore>;
  const failures = Object.fromEntries(names.map((name) => [name, [] as OutboxFailure[]])) as Record<Name, OutboxFailure[]>;
  const signers = new Map(names.map((name) => [name, castAddressSigner(name)]));
  const addresses = new Map<string, string>([...signers].map(([name, signer]) => [signer.key, name]));
  const resourceHosts = new Map<Name, ReturnType<typeof createFixtureResourceHost>>();
  const knockStores = new Map<Name, KnockStore>();
  const resourceScenario = names.some((name) => hasResourceSetup(setups?.[name]));
  const inferredHosted = new Map<string, string[]>();
  for (const name of names) {
    for (const [app, declaration] of Object.entries(setups?.[name]?.apps ?? {})) {
      if (typeof declaration === "string" || declaration.relay === undefined) continue;
      const host = declaration.relay;
      inferredHosted.set(host, [...new Set([...(inferredHosted.get(host) ?? []), app])]);
    }
  }
  const assembled = Object.fromEntries(names.map((name) => {
    const member = cast[addressIdentity(name)];
    const setup = setups?.[name];
    const signer = signers.get(name)!;
    const base = countingTransport(network.transportFor(signer.key), dials[name]);
    const options = peerOptions?.(name);
    const knockStore = options?.knockStore ?? (resourceScenario ? createMemoryKnockStore() : undefined);
    if (knockStore) knockStores.set(name, knockStore);
    const transport = wrap ? wrap(base, name) : base;
    let host: ReturnType<typeof createFixtureResourceHost> | undefined;
    if (setup && hasResourceSetup(setup) && knockStore) {
      // a host without device options has one device: its identity key, with no history to replay.
      const devices = options?.devices ?? { identity: member.key, ops: createMemoryDeviceOpStore() };
      host = createFixtureResourceHost(setup, stores[name], knockStore, clock, transport, devices, () => network.settle(),
        signer);
      resourceHosts.set(name, host);
    }
    return [name, assemblePeer({
      identity: { key: member.key, card: member.card },
      store: stores[name],
      transport: host?.transport ?? transport,
      signer,
      clock,
      ids: createSeqIds(name),
      directory: castDirectory,
      onOutboxFailure: (entry) => failures[name].push(entry),
      reachability: setup?.reachability === "default" ? undefined : setup?.reachability ?? "open",
      ...(setup?.locks === undefined ? {} : { settings: { locks: setup.locks } }),
      limits: setup?.limits,
      agent: setup?.agent,
      profileDisclosure: { disclosure: [{
        audience: "friend", fields: [...new Set(["game", ...(disclosedApps.get(addressIdentity(name)) ?? [])])]
          .map(app => `ext:${app}` as const),
      }] },
      ...options,
      ...(host && { adminAuthority: options?.adminAuthority ?? host.adminAuthority }),
      knockStore,
      relay: {
        store: setup?.alters === "expiry" ? extendingExpiry(held[name]) : held[name],
        hostedApps: inferredHosted.get(addressIdentity(name)) ??
          (setup?.apps === undefined ? undefined : Object.entries(setup.apps)
            .filter(([, declaration]) => typeof declaration !== "string" && declaration.relay === name)
            .map(([app]) => app)),
        outbox: createMemoryRelayStore(),
        ...(host && { admission: host.admission }),
      },
    })];
  })) as Record<Name, { peer: LocalPeer; core: PeerCore }>;
  const peers = Object.fromEntries(names.map((name) => [name, assembled[name].peer])) as Record<Name, LocalPeer>;
  for (const name of names) {
    for (const [app, declaration] of Object.entries(setups?.[name]?.apps ?? {})) {
      const relay = typeof declaration === "string" || declaration.relay === undefined
        ? undefined
        : { key: cast[declaration.relay].key, provides: true, checkedAt: clock.now() };
      void peers[name].apps.register({
        id: app,
        name: typeof declaration === "string" ? declaration : declaration.name,
        ...(relay === undefined ? {} : { relay }),
      });
    }
  }
  /** the cores behind the facades, for commands the facade does not offer yet. */
  const cores = Object.fromEntries(names.map((name) => [name, assembled[name].core])) as Record<Name, PeerCore>;
  const backupStash = createBackupStash();
  const adapters = Object.fromEntries(names.map((name) => {
    const peer = peers[name];
    peer.registerOutboxKind("test-request", {
      retryEarlyAfterUnreachable: true,
      send: ({ target }) => network.isOnline(signers.get(name)!.key) && network.isOnline(target)
        ? { status: "accepted" } : { status: "retry", reason: "unreachable" },
    });
    return [name, createScenarioPeer(name, peer, backupStash, dials[name], createProbe(network.transportFor(signers.get(name)!.key)),
      (key) => addresses.get(key) ?? castDirectory.nameOf(key as PeerKey) ?? key,
      { failures: failures[name], now: () => clock.now() }, (history) => writeChatHistory(stores[name], history), chatWorld,
      resourceHosts.get(name))];
  })) as Record<Name, ScenarioPeer<Name>>;
  const orderedTrace: { peer: PeerKey; event: TraceEvent }[] = [];
  const trace = Object.fromEntries(names.map((name) => {
    const events: TraceEvent[] = [];
    const peer = peers[name];
    peer.trace(event => { events.push(event); orderedTrace.push({ peer: peer.key, event }); });
    return [name, events];
  })) as Record<Name, TraceEvent[]>;
  const env: ScenarioEnv<Name> = { peers: adapters, clock, network };
  const wire = network.tap();
  for (const name of names) {
    const adapter = adapters[name];
    adapters[name] = {
      ...adapter,
      async run(command, args) {
        // a relay hub that loses its data: everything it held is gone.
        if (command === "loseHeldItems") {
          await held[name].expire(UnixMillisSchema.parse(Number.MAX_SAFE_INTEGER));
          return { ok: true };
        }
        const result = await adapter.run(command, args);
        // resource policy checks on the next step need the completed friend outcome.
        if (resourceScenario && command === "acceptRequest" && result.ok) await settleScenario(env);
        return result;
      },
      async view() {
        return {
          ...await adapter.view(),
          relayPuts: wire.flatMap(frame => {
            let message: unknown;
            try {
              message = JSON.parse(new TextDecoder().decode(frame));
            } catch (error) {
              if (error instanceof SyntaxError) return [];
              throw error;
            }
            if (typeof message !== "object" || message === null || !("type" in message) ||
                message.type !== "haruspex:relay-put" || !("target" in message) ||
                typeof message.target !== "string") return [];
            return [{
              app: "app" in message && typeof message.app === "string" ? message.app : null,
              target: addresses.get(message.target) ?? message.target,
            }];
          }),
        };
      },
    };
  }
  return { clock, network, peers, cores, adapters, env, stores, held, trace, orderedTrace, resourceHosts, knockStores };
}

/** counts the dials a transport makes, to prove a peer stayed silent. */
export function countingTransport(transport: PeerOptions["transport"], dials: string[]): PeerOptions["transport"] {
  const status = transport.status?.bind(transport);
  const subscribeStatus = transport.subscribeStatus?.bind(transport);
  const subscribeReachable = transport.subscribeReachable?.bind(transport);
  return {
    self: transport.self,
    ...(status ? { status } : {}),
    ...(subscribeStatus ? { subscribeStatus } : {}),
    ...(subscribeReachable ? { subscribeReachable } : {}),
    onStream: (handler) => transport.onStream(handler),
    dial: (to) => {
      dials.push(to);
      return transport.dial(to);
    },
  };
}
