// builds a peer facade over a new core. the package entry is peer.ts; this module stays internal so
// the scenario runner can reach core-level methods the facade does not offer yet.

import { parsePeerKey } from "../identity/index.js";
import type { LocalPeer, PeerFailure, PeerResult } from "./api.js";
import { IMPLEMENTED_CAPABILITIES } from "./capabilities.js";
import type { CoreContextOptions } from "./core/context.js";
import { createPeerCore, type PeerCore } from "./core/core.js";
import { PeerLinkError } from "./core/devices/link.js";
import type { CoreCommand } from "./core/outbound.js";
import type { RelayChange } from "./core/settings/connections.js";
import { listRequestOutbox, projectSnapshot, type PeerDirectory } from "./snapshot.js";
import { LinkHostError, type LinkHost, type LinkHostResult } from "./link-host.js";
import type { NotifyOptions } from "./core/notifications/service.js";
import { bindPeerAdmin, type LocalAdminAuthority } from "./admin.js";

const failed = (error: unknown) =>
  ({ ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) }) as const;

export type PeerOptions = Omit<CoreContextOptions, "onChange" | "onInboxEntry"> & NotifyOptions & {
  readonly directory?: PeerDirectory;
  readonly adminAuthority?: LocalAdminAuthority;
};

/** the facade and the core it wraps; only the facade is public, tests reach the core here. */
export function assemblePeer(options: PeerOptions): { peer: LocalPeer; core: PeerCore } {
  const listeners = new Set<() => void>();
  let scheduled = false;
  let closed = false;
  let transportStartAttempted = false;
  let transportStartTimer: ReturnType<typeof setTimeout> | undefined;
  let closing: Promise<void> | undefined;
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
      return failed(error);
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
      return failed(error);
    }
  }

  const changeDevice = (kind: "removeDevice" | "restoreDevice", text: string): Promise<PeerResult> =>
    options.devices
      ? run(() => {
        const key = parsePeerKey(text);
        return key.ok ? { kind, key: key.peer_key } : undefined;
      })
      : Promise.resolve({ ok: false, reason: "not_implemented", capability: "deviceOps" });

  const capabilities = new Set(
    [...IMPLEMENTED_CAPABILITIES].filter(capability => options.relay || capability !== "relayList" && capability !== "relayPolicy"),
  );
  if (options.wipe) capabilities.add("wipe");
  if (options.chat) capabilities.add("reactions");
  const erase = (action: Parameters<typeof core.erase>[0], progress?: Parameters<typeof core.erase>[1]) =>
    core.erase(action, progress).catch(failed);
  const writeConnections = (change: RelayChange) => core.writeConnections(change).catch(failed);
  const facade: LocalPeer = {
    key: core.key,
    ...bindPeerAdmin(core.key, options.clock, options.adminAuthority),
    trace: core.trace,
    groups: core.groups,
    chat: core.chat,
    apps: core.apps,
    as: core.as,
    access: core.access,
    outbox: core.outbox,
    inbox: core.inbox,
    shares: core.shares,
    backup: core.backup,
    notifications: core.notifications,
    subscribeEvents: core.subscribeEvents,
    registerOutboxKind: core.registerOutboxKind,
    devices: {
      openLinkOffer: (options) => startLink(() => core.openLinkOffer(options)),
      linkNewDevice: (text, gate) => startLink(() => core.linkNewDevice(text, gate)),
      removeDevice: (key) => changeDevice("removeDevice", key),
      restoreDevice: (key) => changeDevice("restoreDevice", key),
      eraseDevice: (progress) => erase("eraseDevice", progress),
      destroyIdentity: (progress) => erase("destroyIdentity", progress),
      wipeLocal: () => erase("wipeLocal"),
    },
    profile: {
      get: async () => (await core.read()).profiles.own,
      update: (patch) => run(() => ({ kind: "updateProfile", patch })),
    },
    settings: {
      get: async () => (await core.read()).settings,
      update: (patch) => run(() => ({ kind: "updateSettings", patch })),
      connections: () => core.readConnections().catch(failed),
      addRelay: (key) => writeConnections({ kind: "addRelay", key }),
      removeRelay: (key) => writeConnections({ kind: "removeRelay", key }),
      setRelayPolicy: (key, policy) => writeConnections({ kind: "setRelayPolicy", key, policy }),
      setRelayHolding: (holdFor) => writeConnections({ kind: "setRelayHolding", holdFor }),
      exportBackup: async () => ({ ok: false, reason: "not_available", detail: "backup export is not configured" }),
    },
    async snapshot() {
      const current = await core.read();
      const requestOutbox = await listRequestOutbox(core.outbox);
      if (!core.retired) void options.chat?.seal.start?.().catch((error: unknown) => {
        console.error("seal initialization failed", error instanceof Error ? error.message : String(error));
      });
      const snapshot = {
        ...projectSnapshot({ ...current, requestOutbox }, options.directory), access: current.access, outbox: current.outbox,
        inbox: current.inbox, shares: current.shares,
      };
      // the local snapshot is complete before transport startup is queued.
      if (!core.retired && !closed && !transportStartAttempted && transportStartTimer === undefined) {
        transportStartTimer = setTimeout(() => {
          transportStartTimer = undefined;
          if (core.retired || closed || transportStartAttempted) return;
          transportStartAttempted = true;
          void Promise.resolve(options.transport.start?.()).catch((error: unknown) => {
            if (closed) return;
            console.error("transport startup failed", error instanceof Error ? error.message : String(error));
          });
        });
      }
      return snapshot;
    },
    subscribe(listener) {
      const subscription = () => listener();
      listeners.add(subscription);
      return () => { listeners.delete(subscription); };
    },
    addFriend: (text, introduction) => run(() => {
      const peer = parsePeerKey(text);
      return peer.ok ? { kind: "addFriend", peer: peer.peer_key, introduction } : undefined;
    }),
    respondToRequest: (requestId, action) => run(() => ({ kind: "respondToRequest", requestId, action })),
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
    capabilities: () => capabilities,
    idle: () => core.idle(),
    restart: () => core.restart(),
    close() {
      closed = true;
      if (transportStartTimer !== undefined) {
        clearTimeout(transportStartTimer);
        transportStartTimer = undefined;
      }
      closing ??= (async () => {
        try {
          await core.close();
        } finally {
          await options.transport.shutdown?.();
        }
      })();
      return closing;
    },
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
): Promise<LocalPeer> {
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
