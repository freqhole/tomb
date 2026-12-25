import type { P2PIdentity } from "../../identity/types.js";
import { ed25519Signer } from "../../identity/ed25519.js";
import { openExistingDatabase } from "../../identity/idbStore.js";
import { createIndexedDbSocialStore } from "../../social/store/idb.js";
import { peerCoreSnapshot as createPeerSocialSnapshot } from "../core/ids.js";
import { assemblePeer, type PeerOptions } from "../assemble.js";
import { randomIds, systemClock } from "../clock.js";
import { peerKeyFromNodeId } from "../../transport/node-key.js";
import { createMiddenTransport } from "../../transport/midden-transport.js";
import type { MiddenStreamLike } from "../../transport/midden-stream.js";
import { openOrCreateDatabase } from "../../storage/idb.js";
import { createIndexedDbDeviceOpStore } from "../../devices/idb.js";
import { createIndexedDbAvatarStore } from "../../avatar/idb.js";
import { importLinkBundle } from "../../devices/link/bundle.js";
import { createMemoryDeviceOpStore } from "../../devices/memory.js";
import { createMemoryAvatarStore } from "../../avatar/memory.js";
import { createMemorySocialStore } from "../../social/store/memory.js";
import type { PresenceAudience } from "../../social/profile/presence.js";
import type { Reachability } from "../../social/profile/reachability.js";
import type { Peer } from "../api.js";
import type { Bootstrap, BootstrapMaterial, BootstrapPorts, BootstrapStore } from "./bootstrap.js";
import { createBootstrap } from "./bootstrap.js";
import { castShares, castWorld } from "./world/cast.generated.js";
import { seedBootstrap, SeedBootstrapError } from "./world/seed.js";

export interface MiddenNodeLike {
  node_id(): string;
  secret_key(): Uint8Array;
  open_bi(peerAddr: string, alpn: string): Promise<MiddenStreamLike>;
  accept(): Promise<MiddenStreamLike | null>;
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
}

export type WebBootstrapPorts = Partial<BootstrapPorts<P2PIdentity>>;

/** browser defaults for an app's database prefix, stores, policy and midden transport. */
export interface WebBootstrapOptions {
  readonly appName?: string;
  readonly stores?: WebBootstrapStores;
  /** "indexeddb" is the default; "memory" uses isolated in-memory stores and ignores stores overrides. */
  readonly storage?: "indexeddb" | "memory";
  /** demo-only cast name. implies memory storage; IndexedDB and bootstrap port overrides are refused. */
  readonly seed?: string;
  readonly policy?: {
    readonly reachability?: Reachability;
    readonly presence?: PresenceAudience | { readonly audience?: PresenceAudience };
  };
  /** the app's social limits over the defaults, for the opened, linked or seeded peer. */
  readonly limits?: PeerOptions["limits"];
  /** opt-in relay support for a normal bootstrap, using the app's relay store. */
  readonly relay?: PeerOptions["relay"];
  readonly middenFactory?: MiddenNodeFactory;
  /** optional alias for middenFactory. */
  readonly midden?: MiddenNodeFactory;
  readonly ports?: WebBootstrapPorts;
  readonly clock?: BootstrapPorts<P2PIdentity>["clock"];
  readonly ids?: BootstrapPorts<P2PIdentity>["ids"];
}

const MATERIAL_STORE = "bootstrap_material";

function appPrefix(appName: string): string {
  if (!appName.trim()) throw new Error("appName must not be empty");
  return appName;
}

function createWebStore(databaseName: string): BootstrapStore<P2PIdentity> {
  const open = async () => openExistingDatabase(databaseName);

  async function read(): Promise<BootstrapMaterial<P2PIdentity> | undefined> {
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
  const factory = options.middenFactory ?? options.midden;
  const clock = options.clock ?? systemClock;
  const ids = options.ids ?? randomIds;
  if (options.seed !== undefined && options.ports !== undefined) {
    throw new SeedBootstrapError("seed_ports_override", "a seed cannot use bootstrap port overrides");
  }
  const seeded = options.seed === undefined ? undefined : seedBootstrap({ ...castWorld, ...castShares }, options.seed, {
    storage: options.storage ?? "memory", clock, ids, limits: options.limits,
    transport: async material => (await startNode(material)).transport,
  });
  if (!factory) throw new Error("a midden factory is required");
  const createNode = factory;
  if (seeded) return createBootstrap(seeded);

  async function startNode(material: P2PIdentity) {
    const node = await createNode(material.secret_key);
    if (node.node_id() !== material.node_id) throw new Error("saved identity key does not match its node id");
    const signer = ed25519Signer(material.secret_key);
    const key = peerKeyFromNodeId(node.node_id());
    if (key === undefined || signer.key !== key) throw new Error("midden secret key does not match its node id");
    return { key, signer, transport: createMiddenTransport({ node, self: key }) };
  }

  const stores = options.stores ?? {};
  const memory = options.storage === "memory";
  const identityDatabase = typeof stores.identity === "string"
    ? stores.identity
    : stores.identity?.databaseName ?? `${appName}-identity`;
  let memoryMaterial: BootstrapMaterial<P2PIdentity> | undefined;
  const materialStore: BootstrapStore<P2PIdentity> = memory
    ? {
      async find() { return structuredClone(memoryMaterial); },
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
  const presence = options.policy?.presence;
  const presenceAudience = typeof presence === "string" ? presence : presence?.audience;
  const reachability = options.policy?.reachability;

  const generated = async () => {
    const node = await createNode();
    const signer = ed25519Signer(node.secret_key());
    const key = peerKeyFromNodeId(node.node_id());
    if (key === undefined || signer.key !== key) throw new Error("midden secret key does not match its node id");
    return {
      key: { secret_key: Uint8Array.from(node.secret_key()), node_id: node.node_id(), created_at: clock.now() },
      signer,
    };
  };

  async function start(material: BootstrapMaterial<P2PIdentity>): Promise<Peer> {
    const { key, signer, transport } = await startNode(material.key);
    const ops = memory
      ? (memoryDevices.get(material.identity) ?? (() => {
        const store = createMemoryDeviceOpStore();
        memoryDevices.set(material.identity, store);
        return store;
      })())
      : createIndexedDbDeviceOpStore(stores.devices ?? `${appName}-devices-v1-${material.identity}`);
    await ops.put(material.identity, material.ops);
    let card: { readonly displayName: string; readonly bio: string };
    let profileStore = undefined as ReturnType<typeof createMemorySocialStore> | ReturnType<typeof createIndexedDbSocialStore> | undefined;
    const socialStore = () => {
      if (memory) {
        const existing = memorySocial.get(material.identity);
        if (existing) return existing;
        const created = createMemorySocialStore(createPeerSocialSnapshot(key));
        memorySocial.set(material.identity, created);
        return created;
      }
      return createIndexedDbSocialStore(
        stores.social ?? `${appName}-social-v1-${material.identity}`,
        createPeerSocialSnapshot(key),
      );
    };
    if (material.kind === "created") {
      card = { displayName: material.profile.name, bio: material.profile.bio ?? "" };
    } else {
      profileStore = socialStore();
      const imported = await importLinkBundle(profileStore, material.bundle, material.identity);
      card = { displayName: imported.profile?.name ?? "", bio: imported.profile?.bio ?? "" };
    }
    const store = profileStore ?? socialStore();
    const avatarStore = memory
      ? (memoryAvatars.get(material.identity) ?? (() => {
        const created = createMemoryAvatarStore();
        memoryAvatars.set(material.identity, created);
        return created;
      })())
      : createIndexedDbAvatarStore(stores.avatar ?? `${appName}-avatars-v1-${material.identity}`);
    // the first-run answers are the defaults under any stored choice, so an identity created before
    // they were written reopens with them; app locks still win.
    const answers = material.kind === "created" ? material.profile.settings : undefined;
    const audience = answers?.presenceAudience ?? presenceAudience;
    return assemblePeer({
      identity: { key: material.identity, card },
      store,
      transport,
      signer,
      clock,
      ids,
      devices: { identity: material.identity, ops },
      avatarStore,
      reachability: answers?.reachability ?? reachability,
      presence: audience ? { audience } : undefined,
      settings: answers?.requests ? { requests: answers.requests } : undefined,
      limits: options.limits,
      relay: options.relay,
    }).peer;
  }

  const ports: BootstrapPorts<P2PIdentity> = {
    store: materialStore,
    clock,
    ids,
    generate: generated,
    start,
    exclusive: async <T>(run: () => Promise<T>): Promise<T> => {
      if (memory) return run();
      if (typeof navigator !== "undefined" && navigator.locks) {
        return navigator.locks.request(`${appName}-identity`, () => run());
      }
      return run();
    },
    link: {
      async prepare(signer, key) {
        const node = await createNode(key.secret_key);
        const transport = createMiddenTransport({ node, self: signer.key });
        return {
            transport,
            discard: () => undefined,
        };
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
        const imported = await importLinkBundle(social, material.bundle, material.identity);
        return {
          store: social,
          card: { displayName: imported.profile?.name ?? "", bio: imported.profile?.bio ?? "" },
          limits: options.limits,
          relay: options.relay,
        };
      },
    },
  };

  const overrides = options.ports;
  return createBootstrap(overrides ? { ...ports, ...overrides } : ports);
}
