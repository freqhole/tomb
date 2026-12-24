// builds a peer facade over a new core. the package entry is peer.ts; this module stays internal so
// the scenario runner can reach core-level methods the facade does not offer yet.

import { parsePeerKey } from "../identity/index.js";
import type { Peer, PeerFailure, PeerResult } from "./api.js";
import { IMPLEMENTED_CAPABILITIES } from "./capabilities.js";
import type { CoreContextOptions } from "./core/context.js";
import { createPeerCore, type PeerCore } from "./core/core.js";
import { PeerLinkError } from "./core/devices/link.js";
import type { CoreCommand } from "./core/outbound.js";
import { projectSnapshot, type PeerDirectory } from "./snapshot.js";
import { LinkHostError, type LinkHost, type LinkHostResult } from "./link-host.js";

export type PeerOptions = Omit<CoreContextOptions, "onChange"> & { readonly directory?: PeerDirectory };

/** the facade and the core it wraps; only the facade is public, tests reach the core here. */
export function assemblePeer(options: PeerOptions): { peer: Peer; core: PeerCore } {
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

  async function startLink<T>(start: () => Promise<T>): Promise<{ readonly ok: true; readonly value: T } | PeerFailure> {
    try {
      return { ok: true, value: await start() };
    } catch (error) {
      if (error instanceof PeerLinkError) {
        return error.reason === "not_configured"
          ? { ok: false, reason: "not_implemented", capability: "deviceLink" }
          : { ok: false, reason: error.reason, detail: error.message };
      }
      return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
    }
  }

  const changeDevice = (kind: "removeDevice" | "restoreDevice", key: Peer["key"]): Promise<PeerResult> =>
    options.devices
      ? run(() => ({ kind, key }))
      : Promise.resolve({ ok: false, reason: "not_implemented", capability: "deviceOps" });

  const facade: Peer = {
    key: core.key,
    trace: core.trace,
    groups: core.groups,
    devices: {
      openLinkOffer: (options) => startLink(() => core.openLinkOffer(options)),
      linkNewDevice: (text, gate) => startLink(() => core.linkNewDevice(text, gate)),
      removeDevice: (key) => changeDevice("removeDevice", key),
      restoreDevice: (key) => changeDevice("restoreDevice", key),
    },
    profile: {
      get: async () => (await core.read()).profiles.own,
      update: (patch) => run(() => ({ kind: "updateProfile", patch })),
    },
    settings: {
      get: async () => (await core.read()).settings,
      update: (patch) => run(() => ({ kind: "updateSettings", patch })),
    },
    async snapshot() {
      return projectSnapshot(await core.read(), options.directory);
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
    setReachability: (reachability) => run(() => ({ kind: "setReachability", reachability })),
    capabilities: () => IMPLEMENTED_CAPABILITIES,
    idle: () => core.idle(),
    restart: () => core.restart(),
    close: () => core.close(),
  };
  return { peer: facade, core };
}

export type PeerFromLinkOptions = Omit<PeerOptions, "identity" | "devices" | keyof LinkHost["ports"]> & {
  readonly card: PeerOptions["identity"]["card"];
};

/** waits for the current offer, then transfers stream intake to the full peer. */
export async function createPeerFromLink(
  host: LinkHost,
  options: PeerFromLinkOptions | ((result: LinkHostResult) => PeerFromLinkOptions),
): Promise<Peer> {
  const result = await host.waitForResult();
  if (result === undefined) throw new LinkHostError("not_completed");
  const { identity, ops } = result;
  const { verify, limits, ...ports } = host.ports;
  const { card, ...settings } = typeof options === "function" ? options(result) : options;
  host.stop();
  return assemblePeer({
    ...settings,
    ...ports,
    identity: { key: identity, card },
    devices: { identity, ops, verify, limits },
  }).peer;
}
