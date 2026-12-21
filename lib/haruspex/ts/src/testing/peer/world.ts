// builds a small world of peers on a loopback network and a manual clock, for tests. every peer
// holds items for its friends in a memory relay store and keeps its outcome outbox across restarts.

import type { PeerKey } from "../../identity/index.js";
import { createPeer, type Peer } from "../../peer/peer.js";
import { peerCoreSnapshot } from "../../peer/core/ids.js";
import type { TraceEvent } from "../../peer/trace.js";
import { createMemoryRelayStore } from "../../relay/memory.js";
import { DEFAULT_RELAY_POLICY, type RelayStore } from "../../relay/ports.js";
import { createMemorySocialStore } from "../../social/store/memory.js";
import type { Transport } from "../../transport/ports.js";
import { cast, castByKey, castSigner, createSeqIds } from "./cast.js";
import { createScenarioPeer } from "./adapter.js";
import { createManualClock } from "./clock.js";
import type { PeerSetup } from "./declared.js";
import { createLoopbackNetwork } from "./loopback.js";
import { createProbe } from "./probe.js";
import type { CastName, ScenarioEnv, ScenarioPeer } from "./types.js";

export const castDirectory = {
  nameOf: (key: PeerKey) => castByKey(key)?.name,
};

const MONTH_MS = 30 * 86_400_000;

function socialStore(name: CastName, setup: PeerSetup | undefined) {
  const snapshot = peerCoreSnapshot(cast[name].key);
  const voucher = setup?.acceptsVouchedBy;
  if (voucher === undefined) return createMemorySocialStore(snapshot);
  const { policy } = snapshot;
  const rule = { when: { type: "vouched_by", source: cast[voucher].key }, then: "accept" } as const;
  return createMemorySocialStore({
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
      { ...policy, maxTtlMs: policy.maxTtlMs + MONTH_MS },
    ),
  };
}

export function buildWorld(
  names: readonly CastName[],
  wrap?: (transport: Transport, name: CastName) => Transport,
  setups?: Readonly<Partial<Record<CastName, PeerSetup>>>,
) {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const stores = Object.fromEntries(names.map((name) => [name, socialStore(name, setups?.[name])]));
  const dials = Object.fromEntries(names.map((name) => [name, [] as string[]])) as Record<CastName, string[]>;
  const held = Object.fromEntries(names.map((name) => [name, createMemoryRelayStore()])) as Record<CastName, RelayStore>;
  const peers = Object.fromEntries(names.map((name) => {
    const member = cast[name];
    const setup = setups?.[name];
    const base = countingTransport(network.transportFor(member.key), dials[name]);
    return [name, createPeer({
      identity: { key: member.key, card: member.card },
      store: stores[name],
      transport: wrap ? wrap(base, name) : base,
      signer: castSigner(name),
      clock,
      ids: createSeqIds(name),
      directory: castDirectory,
      reachability: setup?.reachability === "default" ? undefined : setup?.reachability ?? "open",
      relay: {
        store: setup?.alters === "expiry" ? extendingExpiry(held[name]) : held[name],
        policy: setup?.holds === "nobody" ? { ...DEFAULT_RELAY_POLICY, holdFor: "nobody" } : DEFAULT_RELAY_POLICY,
        relays: setup?.relays?.map((relay) => cast[relay].key),
        outbox: createMemoryRelayStore(),
      },
    })];
  })) as Record<CastName, Peer>;
  const adapters = Object.fromEntries(names.map((name) => [
    name, createScenarioPeer(name, peers[name], dials[name], createProbe(network.transportFor(cast[name].key))),
  ])) as Record<CastName, ScenarioPeer>;
  const orderedTrace: { peer: PeerKey; event: TraceEvent }[] = [];
  const trace = Object.fromEntries(names.map((name) => {
    const events: TraceEvent[] = [];
    const peer = peers[name];
    peer.trace(event => { events.push(event); orderedTrace.push({ peer: peer.key, event }); });
    return [name, events];
  })) as Record<CastName, TraceEvent[]>;
  const env: ScenarioEnv = { peers: adapters, clock, network };
  return { clock, network, peers, adapters, env, stores, held, trace, orderedTrace };
}

/** counts the dials a transport makes, to prove a peer stayed silent. */
export function countingTransport(transport: Transport, dials: string[]): Transport {
  return {
    self: transport.self,
    onStream: (handler) => transport.onStream(handler),
    dial: (to) => {
      dials.push(to);
      return transport.dial(to);
    },
  };
}
