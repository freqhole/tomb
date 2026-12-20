import {
  createIdbIdentityStore,
  peerKeyFromLegacyIrohNodeId,
} from "@freqhole/haruspex/identity";
import { createSocialInboxStore } from "@freqhole/haruspex/inbox";
import {
  createIndexedDbSocialStore,
  defaultSocialPolicy,
  type SocialSnapshot,
} from "@freqhole/haruspex/social";
import { DEFAULT_RECORD_LIMITS } from "@freqhole/haruspex/record";
import { shareFragment } from "@freqhole/haruspex/share";
import { MiddenNode, MiddenNodeOptions } from "@freqhole/midden";
import type { HelloApi, HelloIdentity } from "./api.js";
import { APP_ENTRY } from "./apps.js";

const identityStore = createIdbIdentityStore({
  databaseName: "hello-pwa-identity",
  storeName: "identity",
});
let nodePromise: Promise<MiddenNode | null> | undefined;
const inboxStores = new Map<string, ReturnType<typeof createSocialInboxStore>>();

function initialSocialSnapshot(localPeer: SocialSnapshot["localPeer"]): SocialSnapshot {
  return {
    localPeer,
    policy: defaultSocialPolicy(),
    edges: [],
    pendingRequests: [],
    outboundRequests: [],
    relayedRequests: [],
    relayedOutcomes: [],
    rateWindows: [],
    relayItems: [],
    appGrants: [],
    groupMemberships: null,
  };
}

function inboxStoreFor(peerKey: SocialSnapshot["localPeer"]) {
  const cached = inboxStores.get(peerKey);
  if (cached) return cached;
  const socialStore = createIndexedDbSocialStore(
    "hello-pwa-social-v1",
    initialSocialSnapshot(peerKey),
  );
  const store = createSocialInboxStore(socialStore, {
    record: { limits: DEFAULT_RECORD_LIMITS },
    opaqueLimits: DEFAULT_RECORD_LIMITS,
  });
  inboxStores.set(peerKey, store);
  return store;
}

function identityFor(node: MiddenNode): HelloIdentity {
  const binding = peerKeyFromLegacyIrohNodeId(
    { transport: "iroh", node_id: node.node_id() },
    "legacy_ed25519_v1_verified",
  );
  if (!binding.ok) throw new Error("local identity key binding could not be verified");
  return {
    name: `user-${node.node_id().slice(0, 8)}`,
    peerKey: binding.peer_key,
    nodeId: node.node_id(),
  };
}

async function openExistingNode(): Promise<MiddenNode | null> {
  if (!nodePromise) {
    nodePromise = (async () => {
      const saved = await identityStore.get();
      if (!saved) return null;
      const options = new MiddenNodeOptions();
      options.secret_key = saved.secret_key;
      const node = await MiddenNode.create_with_options(options);
      if (node.node_id() !== saved.node_id) {
        throw new Error("saved identity key does not match its node id");
      }
      return node;
    })();
  }
  return nodePromise;
}

async function registerApp(node: MiddenNode): Promise<void> {
  const binding = peerKeyFromLegacyIrohNodeId(
    { transport: "iroh", node_id: node.node_id() },
    "legacy_ed25519_v1_verified",
  );
  if (!binding.ok) throw new Error("local identity key binding could not be verified");
  const store = inboxStoreFor(binding.peer_key);
  const result = await store.registerApp(APP_ENTRY);
  if (!result.ok) {
    throw new Error(`inbox app registration failed: ${JSON.stringify(result.error)}`);
  }
}

export function createWebApi(): HelloApi {
  const whoami = async (): Promise<HelloIdentity | null> => {
    const node = await openExistingNode();
    if (!node) return null;
    const saved = await identityStore.get();
    if (!saved) return null;
    await registerApp(node);
    return identityFor(node);
  };

  return {
    whoami,
    async createIdentity() {
      const create = async () => {
        const existing = await identityStore.get();
        if (existing) {
          nodePromise = undefined;
          const identity = await whoami();
          if (!identity) throw new Error("saved identity could not be opened");
          return identity;
        }
        const node = await MiddenNode.create_with_options(new MiddenNodeOptions());
        const saved = {
          secret_key: node.secret_key(),
          node_id: node.node_id(),
          created_at: Date.now(),
        };
        await identityStore.set(saved);
        nodePromise = Promise.resolve(node);
        await registerApp(node);
        return identityFor(node);
      };
      if (!navigator.locks) {
        throw new Error("identity creation is unavailable because this browser cannot coordinate tabs safely");
      }
      return navigator.locks.request("hello-pwa-identity-create", create);
    },
    async friendLink() {
      const node = await openExistingNode();
      if (!node) throw new Error("create an identity before making a friend link");
      return shareFragment({ kind: "node", nodeId: node.node_id() });
    },
  };
}
