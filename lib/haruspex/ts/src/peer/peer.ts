import { parsePeerKey } from "../identity/index.js";
import type { Peer, PeerResult } from "./api.js";
import { IMPLEMENTED_CAPABILITIES } from "./capabilities.js";
import type { CoreContextOptions } from "./core/context.js";
import { createPeerCore } from "./core/core.js";
import type { CoreCommand } from "./core/outbound.js";
import { projectSnapshot, type PeerDirectory } from "./snapshot.js";

export type { Peer, PeerCapability, PeerResult, PeerSnapshot, PresenceAudience } from "./api.js";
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
    trace: core.trace,
    async snapshot() {
      return projectSnapshot(await core.read(), {
        identity: options.identity,
        directory: options.directory,
        online: core.online(),
        audience: core.presenceAudience(),
      }, core.emergent());
    },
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
    async manageFriend(personId, action, value) {
      return run(() => {
        const peer = parsePeerKey(personId);
        if (!peer.ok) return undefined;
        switch (action) {
          case "alias": return { kind: "setAlias", peer: peer.peer_key, alias: value ?? null };
          case "tag": return { kind: "addTag", peer: peer.peer_key, tag: value ?? "" };
          case "untag": return { kind: "removeTag", peer: peer.peer_key, tag: value ?? "" };
          case "block":
          case "remove": return { kind: action, peer: peer.peer_key };
        }
      });
    },
    unblock: (personId) => run(() => {
      const peer = parsePeerKey(personId);
      return peer.ok ? { kind: "unblock", peer: peer.peer_key } : undefined;
    }),
    setPresenceAudience: (audience) => run(() => ({ kind: "setPresenceAudience", audience })),
    capabilities: () => IMPLEMENTED_CAPABILITIES,
    idle: () => core.idle(),
    restart: () => core.restart(),
    close: () => core.close(),
  };
}
