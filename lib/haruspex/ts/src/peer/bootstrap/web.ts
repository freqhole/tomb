import type { P2PIdentity } from "../../identity/types.js";
import { ed25519Signer } from "../../identity/ed25519.js";
import { openExistingDatabase } from "../../identity/idbStore.js";
import { createIndexedDbSocialStore } from "../../social/store/idb.js";
import { peerCoreSnapshot as createPeerSocialSnapshot } from "../core/ids.js";
import { assemblePeer, type PeerOptions } from "../assemble.js";
import { randomIds, systemClock } from "../clock.js";
import { nodeIdFromPeerKey, peerKeyFromNodeId } from "../../transport/node-key.js";
import { createMiddenTransport } from "../../transport/midden-transport.js";
import type { MiddenStreamLike } from "../../transport/midden-stream.js";
import type { Transport, TransportStatus } from "../../transport/ports.js";
import { openOrCreateDatabase } from "../../storage/idb.js";
import { createIndexedDbDeviceOpStore } from "../../devices/idb.js";
import { createIndexedDbAvatarStore } from "../../avatar/idb.js";
import { importLinkBundle, linkedProfile } from "../../devices/link/bundle.js";
import { createMemoryDeviceOpStore } from "../../devices/memory.js";
import { createMemoryAvatarStore } from "../../avatar/memory.js";
import { createMemorySocialStore } from "../../social/store/memory.js";
import { createGenesis } from "../../devices/statement.js";
import type { PresenceAudience } from "../../social/profile/presence.js";
import type { Reachability } from "../../social/profile/reachability.js";
import type { LocalPeer, Peer } from "../api.js";
import type { Bootstrap, BootstrapMaterial, BootstrapPorts, BootstrapStore, Seed } from "./bootstrap.js";
import { createBootstrap, SeedBootstrapError } from "./bootstrap.js";
import { createIndexedDbSealStore } from "../../seal/idb.js";
import { createMemorySealStore } from "../../seal/memory.js";
import { createManagedSeal, type ManagedSeal } from "../core/chat/seal.js";
import type { Ciphertext, SealPort, SealedThread } from "../chat.js";
import type { PeerKey } from "../../identity/index.js";
import type { BackupCopyFound, BackupResult } from "../backup.js";
import { createIdbKnockStore } from "../../knock/idb.js";
import { createMemoryKnockStore } from "../../knock/memory.js";
import { logger } from "../../log.js";

const log = logger("peer.bootstrap.web");

export interface MiddenNodeLike {
  node_id(): string;
  secret_key(): Uint8Array;
  open_bi(peerAddr: string, alpn: string): Promise<MiddenStreamLike>;
  accept(): Promise<MiddenStreamLike | null>;
  free?(): void;
}

export type MiddenNodeFactory = (
  secretKey?: Uint8Array,
) => MiddenNodeLike | Promise<MiddenNodeLike>;

export interface WebBootstrapStores {
  readonly identity?: string | { readonly databaseName: string };
  readonly social?: string;
  readonly devices?: string;
  readonly avatar?: string;
  readonly relay?: string;
  readonly outbox?: string;
  readonly seal?: string;
}

export type WebBootstrapPorts = Partial<BootstrapPorts<P2PIdentity>>;

/** browser defaults for an app's database prefix, stores, policy and midden transport. */
export interface WebBootstrapOptions {
  readonly appName?: string;
  /** the app name this device shows its siblings, beside the page host; defaults to `appName`. */
  readonly appDisplayName?: string;
  readonly stores?: WebBootstrapStores;
  /** "indexeddb" is the default; "memory" uses isolated in-memory stores and ignores stores overrides. */
  readonly storage?: "indexeddb" | "memory";
  /** an injected seed; implies memory storage and refuses bootstrap port overrides. */
  readonly seed?: Seed;
  readonly policy?: {
    readonly reachability?: Reachability;
    readonly presence?: PresenceAudience | { readonly audience?: PresenceAudience };
  };
  /** the app's social limits over the defaults, for the opened, linked or seeded peer. */
  readonly limits?: PeerOptions["limits"];
  /** opt-in relay support for a normal bootstrap, using the app's relay store. */
  readonly relay?: PeerOptions["relay"];
  /** the host's deletion of this device's data for `devices.eraseDevice`; without one, erase is refused. */
  readonly wipe?: PeerOptions["wipe"];
  readonly middenFactory?: MiddenNodeFactory;
  /** optional alias for middenFactory. */
  readonly midden?: MiddenNodeFactory;
  readonly ports?: WebBootstrapPorts;
  readonly clock?: BootstrapPorts<P2PIdentity>["clock"];
  readonly ids?: BootstrapPorts<P2PIdentity>["ids"];
  /** sealed chat is enabled by default; set false for apps that intentionally do not use chat. */
  readonly chat?: boolean;
}

const MATERIAL_STORE = "bootstrap_material";
const PERSISTENCE_REQUESTED_KEY = "haruspex.storage-persistence-requested";

function appPrefix(appName: string): string {
  if (!appName.trim()) throw new Error("appName must not be empty");
  return appName;
}

function createLazySeal(options: Parameters<typeof createManagedSeal>[0]): SealPort & { start(): Promise<void> } {
  let state: "loading" | "ready" | "unavailable" = "loading";
  let real: ManagedSeal | undefined;
  let opening: Promise<ManagedSeal> | undefined;
  let failure: unknown;
  const open = () => opening ??= createManagedSeal(options).then((seal) => {
    real = seal;
    state = "ready";
    failure = undefined;
    return seal;
  }).catch((error: unknown) => {
    state = "unavailable";
    failure = error;
    throw error;
  });
  const unavailable = (): never => {
    if (state === "loading") throw new Error("seal is loading");
    throw failure instanceof Error ? failure : new Error("seal unavailable");
  };
  return {
    status: () => state,
    start: () => open().then(() => undefined),
    async seal(to, contentType, body, now) {
      if (!real) await open();
      const seal = real;
      if (!seal) return unavailable();
      return seal.seal(to, contentType, body, now);
    },
    async acked(out, receipt, now) {
      if (!real) await open();
      const seal = real;
      if (!seal) return unavailable();
      return seal.acked(out, receipt, now);
    },
    async open(sealed: Ciphertext, now) {
      if (!real) await open();
      const seal = real;
      if (!seal) return unavailable();
      return seal.open(sealed, now);
    },
    async offer(to: PeerKey, now) {
      if (!real) await open();
      const seal = real;
      if (!seal) return unavailable();
      return seal.offer(to, now);
    },
    async learn(identity: PeerKey, devices: readonly PeerKey[], bundles: readonly unknown[], now) {
      if (!real) await open();
      const seal = real;
      if (!seal) return unavailable();
      return seal.learn(identity, devices, bundles, now);
    },
    async lacking(devices) {
      if (!real) await open();
      const seal = real;
      if (!seal) return unavailable();
      return seal.lacking(devices);
    },
    async tick(now) {
      if (!real) await open();
      const seal = real;
      if (!seal) return unavailable();
      return seal.tick(now);
    },
    async threads(): Promise<readonly SealedThread[]> {
      if (!real) await open();
      const seal = real;
      if (!seal) return unavailable();
      return seal.threads();
    },
  };
}

function createWebStore(databaseName: string): BootstrapStore<P2PIdentity> {
  const open = async () => openExistingDatabase(databaseName);
  let persistence: Promise<void> | undefined;

  async function requestPersistence() {
    const storage = globalThis.navigator?.storage;
    if (!storage?.persist) {
      if (typeof window !== "undefined") log.warn("storage-persistence-unavailable", "persistent storage request unavailable");
      return;
    }
    if (typeof window !== "undefined") {
      try {
        if (window.localStorage.getItem(PERSISTENCE_REQUESTED_KEY) === "1") return;
        window.localStorage.setItem(PERSISTENCE_REQUESTED_KEY, "1");
      } catch {
        log.warn("storage-persistence-marker-failed", "could not remember the persistent storage request");
      }
    }
    try {
      if (!await storage.persist()) log.warn("storage-persistence-refused", "browser refused persistent storage");
    } catch {
      log.warn("storage-persistence-failed", "persistent storage request failed");
    }
  }

  async function read(): Promise<BootstrapMaterial<P2PIdentity> | undefined> {
    persistence ??= requestPersistence();
    const db = await open();
    if (!db) return undefined;
    try {
      if (!db.objectStoreNames.contains(MATERIAL_STORE)) return undefined;
      return await new Promise((resolve, reject) => {
        const request = db.transaction(MATERIAL_STORE).objectStore(MATERIAL_STORE).get("material");
        request.onsuccess = () => resolve(request.result as BootstrapMaterial<P2PIdentity> | undefined);
        request.onerror = () => reject(request.error);
      });
    } finally {
      db.close();
    }
  }

  return {
    find: read,
    async createIfAbsent(material) {
      const db = await openOrCreateDatabase(databaseName, MATERIAL_STORE);
      try {
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(MATERIAL_STORE, "readwrite");
          const store = tx.objectStore(MATERIAL_STORE);
          const get = store.get("material");
          get.onsuccess = () => {
            if (get.result !== undefined) {
              tx.abort();
              return;
            }
            store.put(material, "material");
          };
          tx.oncomplete = () => resolve({ ok: true });
          tx.onabort = () => resolve({ ok: false, reason: "identity_exists" });
          tx.onerror = () => reject(tx.error ?? new Error("could not save bootstrap identity"));
        });
      } finally {
        db.close();
      }
    },
  };
}

export function openWebBootstrap(options: WebBootstrapOptions): Bootstrap {
  const appName = appPrefix(options.appName ?? "haruspex");
  const host = typeof location === "undefined" ? undefined : location.host || undefined;
  const sync = { app: { name: options.appDisplayName ?? appName, ...(host && { host }) } };
  const factory = options.middenFactory ?? options.midden;
  const clock = options.clock ?? systemClock;
  const ids = options.ids ?? randomIds;
  if (options.seed !== undefined && options.ports !== undefined) {
    throw new SeedBootstrapError("seed_ports_override", "a seed cannot use bootstrap port overrides");
  }
  if (options.seed !== undefined && options.storage === "indexeddb") {
    throw new SeedBootstrapError("persistent_seed", "a seed requires memory storage");
  }
  const createNode = factory as MiddenNodeFactory;

  async function startNode(secret: Uint8Array, self: PeerKey) {
    const node = await createNode(secret);
    try {
      return createMiddenTransport({ node, self });
    } catch (error) {
      node.free?.();
      throw error;
    }
  }

  async function claimNode(): Promise<(() => Promise<void>) | undefined> {
    if (memory) return;
    const locks = globalThis.navigator?.locks;
    if (!locks) {
      if (typeof window === "undefined") return;
      throw new Error("browser node startup requires Web Locks");
    }
    return new Promise((resolve, reject) => {
      const claimed = locks.request(`haruspex-node:${identityDatabase}`, { ifAvailable: true }, lock => {
        if (!lock) {
          reject(new Error("another tab is running the browser node"));
          return;
        }
        return new Promise<void>(release => resolve(async () => {
          release();
          await claimed;
        }));
      });
      void claimed.catch(reject);
    });
  }

  function lazyTransport(material: P2PIdentity) {
    const signer = ed25519Signer(material.secret_key);
    const self = peerKeyFromNodeId(material.node_id);
    if (self === undefined || signer.key !== self) throw new Error("midden secret key does not match its node id");
    let nodeTransport: Transport | undefined;
    let opening: Promise<void> | undefined;
    let handler: Parameters<Transport["onStream"]>[0] | undefined;
    let stop: (() => void) | undefined;
    let release: (() => Promise<void>) | undefined;
    let closed = false;
    let status: TransportStatus = "connecting";
    const listeners = new Set<(status: TransportStatus) => void>();
    const setStatus = (next: TransportStatus) => {
      if (status === next) return;
      status = next;
      for (const listener of listeners) listener(next);
    };
    const start = () => {
      if (closed) return Promise.resolve();
      return opening ??= (async () => {
        release = await claimNode();
        try {
          if (closed) return;
          const transport = await startNode(material.secret_key, self);
          if (closed) {
            await transport.shutdown?.();
            return;
          }
          nodeTransport = transport;
          transport.subscribeStatus?.(setStatus);
          if (handler) stop = transport.onStream(handler);
          setStatus(transport.status?.() ?? "online");
        } finally {
          if (!nodeTransport) await release?.();
        }
      })().catch((error: unknown) => {
        if (!closed) setStatus("offline");
        throw error;
      });
    };
    return {
      self,
      status: () => status,
      subscribeStatus(listener) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
      start,
      async shutdown() {
        if (closed) return;
        closed = true;
        stop?.();
        stop = undefined;
        setStatus("offline");
        if (nodeTransport) {
          try {
            await nodeTransport.shutdown?.();
          } finally {
            nodeTransport = undefined;
            await release?.();
          }
        }
      },
      async dial(to) {
        if (nodeTransport) return nodeTransport.dial(to);
        return { ok: false, error: { kind: "unreachable", detail: "transport is connecting" } };
      },
      onStream(next) {
        handler = next;
        if (nodeTransport) stop = nodeTransport.onStream(next);
        return () => {
          if (handler !== next) return;
          handler = undefined;
          stop?.();
          stop = undefined;
        };
      },
    } satisfies Transport;
  }

  const stores = options.stores ?? {};
  const memory = options.storage === "memory" || options.seed !== undefined;
  const identityDatabase = typeof stores.identity === "string"
    ? stores.identity
    : stores.identity?.databaseName ?? `${appName}-identity`;
  const generated = async (secret: Uint8Array = crypto.getRandomValues(new Uint8Array(32))) => {
    const secret_key = secret;
    const signer = ed25519Signer(secret_key);
    const node_id = nodeIdFromPeerKey(signer.key);
    if (node_id === undefined) throw new Error("midden secret key does not match its node id");
    return {
      key: { secret_key, node_id, created_at: clock.now() },
      signer,
    };
  };
  let memoryMaterial: BootstrapMaterial<P2PIdentity> | undefined;
  const materialStore: BootstrapStore<P2PIdentity> = memory
    ? {
      async find() {
        if (options.seed && memoryMaterial === undefined) {
          const { key, signer } = await generated(options.seed.secret());
          memoryMaterial = {
            kind: "created", key, identity: signer.key, ops: [await createGenesis(signer)],
            profile: options.seed.profile(),
          };
        }
        return structuredClone(memoryMaterial);
      },
      async createIfAbsent(material) {
        if (memoryMaterial !== undefined) return { ok: false, reason: "identity_exists" };
        memoryMaterial = structuredClone(material);
        return { ok: true };
      },
    }
    : createWebStore(identityDatabase);
  const memorySocial = new Map<string, ReturnType<typeof createMemorySocialStore>>();
  const memoryDevices = new Map<string, ReturnType<typeof createMemoryDeviceOpStore>>();
  const memoryAvatars = new Map<string, ReturnType<typeof createMemoryAvatarStore>>();
  const memorySeals = new Map<string, ReturnType<typeof createMemorySealStore>>();
  const memoryKnocks = new Map<string, ReturnType<typeof createMemoryKnockStore>>();
  const presence = options.policy?.presence;
  const presenceAudience = typeof presence === "string" ? presence : presence?.audience;
  const reachability = options.policy?.reachability;

  const avatars = (identity: PeerKey) => {
    if (!memory) return createIndexedDbAvatarStore(stores.avatar ?? `${appName}-avatars-v1-${identity}`);
    const existing = memoryAvatars.get(identity);
    if (existing) return existing;
    const created = createMemoryAvatarStore();
    memoryAvatars.set(identity, created);
    return created;
  };

  const chatOptions = (material: BootstrapMaterial<P2PIdentity>): PeerOptions["chat"] => {
    if (options.chat === false) return undefined;
    const sealStore = memory
      ? (memorySeals.get(material.identity) ?? (() => {
        const store = createMemorySealStore();
        memorySeals.set(material.identity, store);
        return store;
      })())
      : createIndexedDbSealStore(stores.seal ?? `${appName}-seal-v1-${material.identity}`);
    const lazy = createLazySeal({
      store: sealStore,
      me: { seed: material.key.secret_key, identity: material.identity },
      options: { current_suite: "mls-1", tickets: { suites: ["mls-1"], per_suite: 2, last_resort: 1, refill_below: 1 } },
      rngSeed: material.key.secret_key,
    });
    return { seal: lazy };
  };

  const knocks = (identity: PeerKey) => {
    if (!memory) return createIdbKnockStore({
      databaseName: `${appName}-knocks-v1-${identity}`,
      storeName: "knocks",
    });
    const existing = memoryKnocks.get(identity);
    if (existing) return existing;
    const created = createMemoryKnockStore();
    memoryKnocks.set(identity, created);
    return created;
  };

  if (!factory) throw new Error("a midden factory is required");

  async function start(material: BootstrapMaterial<P2PIdentity>): Promise<Peer> {
    const signer = ed25519Signer(material.key.secret_key);
    const ops = memory
      ? (memoryDevices.get(material.identity) ?? (() => {
        const store = createMemoryDeviceOpStore();
        memoryDevices.set(material.identity, store);
        return store;
      })())
      : createIndexedDbDeviceOpStore(stores.devices ?? `${appName}-devices-v1-${material.identity}`);
    await ops.put(material.identity, material.ops);
    let card: Parameters<typeof assemblePeer>[0]["identity"]["card"];
    let profileStore = undefined as ReturnType<typeof createMemorySocialStore> | ReturnType<typeof createIndexedDbSocialStore> | undefined;
    const socialStore = () => {
      if (memory) {
        const existing = memorySocial.get(material.identity);
        if (existing) return existing;
        const created = createMemorySocialStore(createPeerSocialSnapshot(material.identity));
        memorySocial.set(material.identity, created);
        return created;
      }
      return createIndexedDbSocialStore(
        stores.social ?? `${appName}-social-v1-${material.identity}`,
        createPeerSocialSnapshot(material.identity),
      );
    };
    if (material.kind !== "linked") {
      card = { displayName: material.profile.name, bio: material.profile.bio ?? "" };
    } else {
      profileStore = socialStore();
      const { profile } = await importLinkBundle(profileStore, material.bundle, material.identity);
      card = linkedProfile(profile, material.bundle.profileStatus);
    }
    const store = profileStore ?? socialStore();
    // the first-run answers are the defaults under any stored choice, so an identity created before
    // they were written reopens with them; app locks still win.
    const answers = material.kind === "created" ? material.profile.settings : undefined;
    const audience = answers?.presenceAudience ?? presenceAudience;
    const peerOptions: PeerOptions = {
      identity: { key: material.identity, card },
      store,
      transport: lazyTransport(material.key),
      signer,
      clock,
      ids,
      knockStore: knocks(material.identity),
      devices: { identity: material.identity, ops },
      ...(options.seed ? {} : {
        sync,
        avatarStore: avatars(material.identity),
        reachability: answers?.reachability ?? reachability,
        presence: audience ? { audience } : undefined,
        settings: answers?.requests ? { requests: answers.requests } : undefined,
        relay: options.relay,
        wipe: options.wipe,
      }),
      limits: options.limits,
      chat: chatOptions(material),
    };
    const seeded = await options.seed?.populate({ social: store, options: async () => peerOptions }, material, clock);
    const peer = assemblePeer(seeded ? { ...peerOptions, directory: seeded.directory } : peerOptions).peer;
    if (seeded) {
      try {
        await seeded.finish(peer);
      } catch (error) {
        await peer.close();
        throw error;
      }
    }
    return peer;
  }

  const ports: BootstrapPorts<P2PIdentity> = {
    store: materialStore,
    clock,
    ids,
    generate: () => generated(),
    start,
    exclusive: async <T>(run: () => Promise<T>): Promise<T> => {
      if (memory) return run();
      if (typeof navigator !== "undefined" && navigator.locks) {
        return navigator.locks.request(`${appName}-identity`, () => run());
      }
      return run();
    },
    async findBackupCopy(code): Promise<BackupResult<BackupCopyFound>> {
      const lookup = openWebBootstrap({
        appName: `${appName}-backup-lookup`,
        storage: "memory",
        relay: options.relay,
        middenFactory: factory,
        clock,
        ids,
        chat: false,
      });
      let peer: Peer | undefined;
      try {
        const opened = await lookup.open();
        if (!opened.ok) return { ok: false, reason: "failed", detail: "could not start a temporary backup lookup" };
        const created = await lookup.createIdentity({ name: "backup lookup" });
        if (!created.ok) return { ok: false, reason: "failed", detail: "could not start a temporary backup lookup" };
        const state = lookup.state();
        if (state.phase !== "ready") return { ok: false, reason: "failed", detail: "temporary backup lookup is not ready" };
        const local = state.peer as LocalPeer;
        peer = local;
        await local.snapshot();
        return await local.backup.findCopy(code);
      } catch (error) {
        return { ok: false, reason: "failed", detail: error instanceof Error ? error.message : String(error) };
      } finally {
        await peer?.close();
      }
    },
    link: {
      async prepare(_signer, key) {
        const transport = lazyTransport(key);
        await transport.start();
        return { transport, discard: transport.shutdown };
      },
      async options(material) {
        const social = memory
          ? (memorySocial.get(material.identity) ?? (() => {
            const created = createMemorySocialStore(createPeerSocialSnapshot(material.identity));
            memorySocial.set(material.identity, created);
            return created;
          })())
          : createIndexedDbSocialStore(
            stores.social ?? `${appName}-social-v1-${material.identity}`,
            createPeerSocialSnapshot(material.identity),
          );
        const { profile } = await importLinkBundle(social, material.bundle, material.identity);
        return {
          store: social,
          card: linkedProfile(profile, material.bundle.profileStatus),
          sync,
          avatarStore: avatars(material.identity),
          limits: options.limits,
          relay: options.relay,
          wipe: options.wipe,
          chat: chatOptions(material),
        };
      },
    },
  };

  const overrides = options.ports;
  return createBootstrap(overrides ? { ...ports, ...overrides } : ports);
}
