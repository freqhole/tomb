import { parsePeerKey } from "../identity/index.js";
import type { Peer, PeerResult } from "./api.js";
import { IMPLEMENTED_CAPABILITIES } from "./capabilities.js";
import type { CoreContextOptions } from "./core/context.js";
import { createPeerCore } from "./core/core.js";
import type { CoreCommand } from "./core/outbound.js";
import { projectSnapshot, type PeerDirectory } from "./snapshot.js";

export type { Peer, PeerCapability, PeerResult, PeerSnapshot } from "./api.js";
export { IMPLEMENTED_CAPABILITIES };
export type PeerOptions = Omit<CoreContextOptions, "onChange"> & { readonly directory?: PeerDirectory };

export function createPeer(options: PeerOptions): Peer {
  const listeners = new Set<() => void>();
  let scheduled = false;
  const core = createPeerCore({
    ...options,
    onChange() {
      if (scheduled || listeners.size === 0) return;
      scheduled = true;
      setTimeout(() => {
        scheduled = false;
        for (const listener of [...listeners]) {
          if (!listeners.has(listener)) continue;
          try {
            listener();
          } catch (error) {
            console.error("peer change listener failed", error);
          }
        }
      }, 0);
    },
  });

  async function run(makeCommand: () => CoreCommand | undefined): Promise<PeerResult> {
    try {
      const command = makeCommand();
      if (command === undefined) return { ok: false, reason: "refused", detail: "invalid peer key" };
      return await core.run(command);
    } catch (error) {
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  return {
    key: core.key,
    async snapshot() { return projectSnapshot(await core.read(), options, core.emergent()); },
    subscribe(listener) {
      const subscription = () => listener();
      listeners.add(subscription);
      return () => { listeners.delete(subscription); };
    },
    addFriend: (peer, introduction) => run(() => ({ kind: "addFriend", peer, introduction })),
    async respondToRequest(requestId, action) {
      if (action === "ignore") return { ok: false, reason: "not_implemented", capability: "respondToRequest" };
      return run(() => ({ kind: "respondToRequest", requestId, action }));
    },
    async manageFriend(personId, action) {
      if (action === "alias" || action === "mute") {
        return { ok: false, reason: "not_implemented", capability: "friendManagement" };
      }
      return run(() => {
        const peer = parsePeerKey(personId);
        return peer.ok ? { kind: action, peer: peer.peer_key } : undefined;
      });
    },
    unblock: (personId) => run(() => {
      const peer = parsePeerKey(personId);
      return peer.ok ? { kind: "unblock", peer: peer.peer_key } : undefined;
    }),
    capabilities: () => IMPLEMENTED_CAPABILITIES,
    idle: () => core.idle(),
    restart: () => core.restart(),
    close: () => core.close(),
  };
}
