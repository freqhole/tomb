// builds a small world of peer cores on a loopback network and a manual clock, for tests.

import { createPeerCore, type PeerCore } from "../../peer/core/core.js";
import { createPeerCoreStore } from "../../peer/core/ids.js";
import type { Transport } from "../../transport/ports.js";
import { cast, castByKey, createSeqIds } from "../cast.js";
import { createManualClock } from "./clock.js";
import { createLoopbackNetwork } from "./loopback.js";
import type { CastName, ScenarioEnv, ScenarioPeer } from "./types.js";

export const castDirectory = {
  nameOf: (key: string) => castByKey(key as never)?.name,
  keyOf: (name: string) => cast[name as CastName]?.key,
};

export function buildWorld(
  names: readonly CastName[],
  wrap?: (transport: Transport, name: CastName) => Transport,
) {
  const clock = createManualClock();
  const network = createLoopbackNetwork({ clock });
  const stores = Object.fromEntries(names.map((name) => [name, createPeerCoreStore(cast[name].key)]));
  const cores = Object.fromEntries(names.map((name) => {
    const member = cast[name];
    const base = network.transportFor(member.key);
    return [name, createPeerCore({
      identity: { key: member.key, card: member.card },
      store: stores[name],
      transport: wrap ? wrap(base, name) : base,
      clock,
      ids: createSeqIds(name),
      name,
      directory: castDirectory,
    })];
  })) as Record<CastName, PeerCore>;
  const env: ScenarioEnv = { peers: cores as Record<CastName, ScenarioPeer>, clock, network };
  return { clock, network, cores, env, stores };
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
