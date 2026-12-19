// spume's legacy parser and peer-address policy over the shared browser store.
import { unwrap } from "idb";
import { createSavedConnectionStore } from "@freqhole/haruspex/flows";
import { initAppDB } from "../../storage/db";
import {
  STORE_REMOTES,
  type Remote,
  safeParseRemote,
  isP2PRemote,
} from "../../storage/types";
import type { RemoteBackend } from "./types";
import { peerAddressMatches } from "./peerAddressMatches";

const store = createSavedConnectionStore<Remote>({
  openDatabase: async () => unwrap(await initAppDB()),
  storeName: STORE_REMOTES,
  parse: safeParseRemote,
});

async function getByPeerAddr(peerAddr: string): Promise<Remote | undefined> {
  const all = await store.list();
  for (const remote of all) {
    if (!isP2PRemote(remote)) continue;
    if (peerAddressMatches(remote.peer_addr, peerAddr)) return remote;
  }
  return undefined;
}

export const idbBackend: RemoteBackend = {
  ...store,
  getByPeerAddr,
};
