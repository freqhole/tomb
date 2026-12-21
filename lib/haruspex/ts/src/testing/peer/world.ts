// builds a small world of peers on a loopback network and a manual clock, for tests.

import type { PeerKey } from "../../identity/index.js";
import { createPeer, type Peer } from "../../peer/peer.js";
import { createPeerCoreStore } from "../../peer/core/ids.js";
import type { Transport } from "../../transport/ports.js";
import { cast, castByKey, castSigner, createSeqIds } from "./cast.js";
import { createScenarioPeer } from "./adapter.js";
import { createManualClock } from "./clock.js";
import { createLoopbackNetwork } from "./loopback.js";
import type { CastName, ScenarioEnv, ScenarioPeer } from "./types.js";

export const castDirectory = {
  nameOf: (key: PeerKey) => castByKey(key)?.name,
};

export function buildWorld(
  names: readonly CastName[],
  wrap?: (transport: Transport, name: CastName) => Transport,
) {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const stores = Object.fromEntries(names.map((name) => [name, createPeerCoreStore(cast[name].key)]));
  const peers = Object.fromEntries(names.map((name) => {
    const member = cast[name];
    const base = network.transportFor(member.key);
    return [name, createPeer({
      identity: { key: member.key, card: member.card },
      store: stores[name],
      transport: wrap ? wrap(base, name) : base,
      signer: castSigner(name),
      clock,
      ids: createSeqIds(name),
      directory: castDirectory,
    })];
  })) as Record<CastName, Peer>;
  const adapters = Object.fromEntries(names.map((name) => [name, createScenarioPeer(name, peers[name])])) as Record<CastName, ScenarioPeer>;
  const env: ScenarioEnv = { peers: adapters, clock, network };
  return { clock, network, peers, adapters, env, stores };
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
