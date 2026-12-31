// builds a peer facade over a new core. the package entry is peer.ts; this module stays internal so
// the scenario runner can reach core-level methods the facade does not offer yet.

import { parsePeerKey } from "../identity/index.js";
import type { DeviceAppearance } from "../devices/schema.js";
import { logger } from "../log.js";
import type { LocalPeer, PeerFailure, PeerResult } from "./api.js";
import { IMPLEMENTED_CAPABILITIES } from "./capabilities.js";
import type { CoreContextOptions } from "./core/context.js";
import { createPeerCore, type PeerCore } from "./core/core.js";
import { PeerLinkError } from "./core/devices/link.js";
import type { CoreCommand } from "./core/outbound.js";
import { listRequestOutbox, projectSnapshot, type PeerDirectory } from "./snapshot.js";
import { LinkHostError, type LinkHost, type LinkHostResult } from "./link-host.js";
import type { NotifyOptions } from "./core/notifications/service.js";
import { bindPeerAdmin, type LocalAdminAuthority } from "./admin.js";

const log = logger("peer.assemble");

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
          } catch (_error) {
            log.error("listener-change", "peer change listener failed");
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

  const changeDevice = (kind: "removeDevice" | "restoreDevice" | "editDeviceAppearance", text: string, appearance?: DeviceAppearance): Promise<PeerResult> =>
    options.devices
      ? run(() => {
        const key = parsePeerKey(text);
        if (!key.ok) return;
        return kind === "editDeviceAppearance" ? { kind, key: key.peer_key, appearance: appearance ?? {} } : { kind, key: key.peer_key };
      })
      : Promise.resolve({ ok: false, reason: "not_implemented", capability: "deviceOps" });

  const capabilities = new Set(
    [...IMPLEMENTED_CAPABILITIES].filter(capability => options.relay || capability !== "relayUse"),
  );
  if (options.wipe) capabilities.add("wipe");
  if (options.chat) capabilities.add("reactions");
  const erase = (action: Parameters<typeof core.erase>[0], progress?: Parameters<typeof core.erase>[1]) =>
    core.erase(action, progress).catch(failed);
  // queued once, after the first local snapshot or the first call that must reach the network.
  const startTransport = () => {
    if (core.retired || closed || transportStartAttempted || transportStartTimer !== undefined) return;
    transportStartTimer = setTimeout(() => {
      transportStartTimer = undefined;
      if (core.retired || closed || transportStartAttempted) return;
      transportStartAttempted = true;
      void Promise.resolve(options.transport.start?.()).catch((_error: unknown) => {
        if (closed) return;
        log.error("transport-start", "transport startup failed");
      });
    });
  };
  const localAdmin = bindPeerAdmin(core.key, options.clock, options.adminAuthority);
  const facade: LocalPeer = {
    key: core.key,
    ...localAdmin,
    admin: (resource, authority) => authority === undefined
      ? localAdmin.admin(resource) : core.adminVia(resource, authority),
    trace: core.trace,
    groups: core.groups,
    chat: core.chat,
    apps: core.apps,
    as: core.as,
    access: core.access,
    // a first-run invite screen may join before anything has asked for a snapshot.
    invites: {
      inspect: (input) => (startTransport(), core.invites.inspect(input)),
      redeem: (input) => (startTransport(), core.invites.redeem(input)),
    },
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
      renameDevice: (key, label) => changeDevice("editDeviceAppearance", key, { label }),
      editDeviceAppearance: (key, appearance) => changeDevice("editDeviceAppearance", key, appearance),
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
    },
    async snapshot() {
      const current = await core.read();
      const requestOutbox = await listRequestOutbox(core.outbox);
      if (!core.retired) void options.chat?.seal.start?.().catch((_error: unknown) => {
        log.error("seal-init", "seal initialization failed");
      });
      const snapshot = {
        ...projectSnapshot({ ...current, requestOutbox }, options.directory), access: current.access, outbox: current.outbox,
        inbox: current.inbox, shares: current.shares,
      };
      startTransport();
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
          case "block": return { kind: action, peer: peer.peer_key };
          case "remove": return { kind: action, peer: peer.peer_key, keepChat: value === "keep-chat" };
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
