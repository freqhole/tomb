// browser composition: explicit iroh identity creation and the public share codec.
import { createIdbIdentityStore, peerKeyFromLegacyIrohNodeId } from "@freqhole/haruspex/identity";
import { createExtRegistry, DEFAULT_RECORD_LIMITS } from "@freqhole/haruspex/record";
import { createSocialInboxStore, type InboxStore } from "@freqhole/haruspex/inbox";
import { loadInboxPanel, type InboxPanelInput } from "@freqhole/haruspex/panel";
import {
  createIndexedDbSocialStore,
  defaultSocialPolicy,
  type SocialSnapshot,
  type AppGrantBody,
} from "@freqhole/haruspex/social";
import { shareFragment } from "@freqhole/haruspex/share";
import type { UnixMillis } from "@freqhole/haruspex/social";
import { MiddenNode, MiddenNodeOptions } from "@freqhole/midden";
import type { HelloApi, HelloIdentity } from "./api.js";
import { assertFileSize, CHAT_DISABLED_MESSAGE, toHelloIdentity } from "./api.js";
import { HELLO_HARUSPEX_APP, inboxAppEntry, type HelloAppInfo } from "./apps.js";

const identityStore = createIdbIdentityStore({
  databaseName: "hello-identity",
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
    "hello-social-v1",
    initialSocialSnapshot(peerKey),
  );
  const inboxStore = createSocialInboxStore(socialStore, {
    record: { limits: DEFAULT_RECORD_LIMITS },
    opaqueLimits: DEFAULT_RECORD_LIMITS,
  });
  inboxStores.set(peerKey, inboxStore);
  return inboxStore;
}

function inboxStoreForApp(store: InboxStore, appId: string): InboxStore {
  return {
    ...store,
    list: (query) => store.list({ ...query, app: appId }),
  };
}

function cardList(cards: readonly { id: string; kind: string; title: string; subtitle?: string }[]) {
  return cards.map((card) => ({
    id: card.id,
    title: card.title,
    subtitle: card.subtitle,
    kind: card.kind,
    safe: false,
  }));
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

function toIdentity(
  node: MiddenNode,
  createdAt: number,
): HelloIdentity {
  const binding = peerKeyFromLegacyIrohNodeId(
    { transport: "iroh", node_id: node.node_id() },
    "legacy_ed25519_v1_verified",
  );
  if (!binding.ok) throw new Error("local identity key binding could not be verified");
  return toHelloIdentity({
    node_id: node.node_id(),
    secret_key: node.secret_key(),
    created_at: createdAt,
  }, binding.peer_key);
}

async function whoami(app: HelloAppInfo): Promise<HelloIdentity | null> {
  const node = await openExistingNode();
  if (!node) return null;
  const saved = await identityStore.get();
  if (!saved) return null;
  const binding = peerKeyFromLegacyIrohNodeId(
    { transport: "iroh", node_id: node.node_id() },
    "legacy_ed25519_v1_verified",
  );
  if (!binding.ok) throw new Error("local identity key binding could not be verified");
  const registered = await inboxStoreFor(binding.peer_key).registerApp(inboxAppEntry(app));
  if (!registered.ok) {
    throw new Error(`inbox app registration failed: ${JSON.stringify(registered.error)}`);
  }
  return toIdentity(node, saved.created_at);
}

export async function createWebApi(app: HelloAppInfo = HELLO_HARUSPEX_APP): Promise<HelloApi> {
  return {
    app,
    capabilities: {
      friendLink: true,
      addFriend: false,
      friends: false,
      messages: false,
      inbox: true,
      files: false,
      events: false,
      profile: false,
      createIdentity: true,
      profileNotice: "profile setup is carried: the public TypeScript profile rules have no IndexedDB profile store, and avatar-blob composition is not verified.",
    },
    whoami: () => whoami(app),
    async createIdentity() {
      const create = async () => {
        const existing = await identityStore.get();
        if (existing) {
          nodePromise = undefined;
          const identity = await whoami(app);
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
        return toIdentity(node, saved.created_at);
      };
      const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
      if (!locks) {
        throw new Error("identity creation is unavailable because this browser cannot coordinate tabs safely");
      }
      return locks.request("hello-identity-create", create);
    },
    async friendLink() {
      const node = await openExistingNode();
      if (!node) throw new Error("create an identity before making a friend link");
      return shareFragment({ kind: "node", nodeId: node.node_id() });
    },
    async addFriend() {
      throw new Error("adding friends needs the verified friend-request flow");
    },
    async sendMessage() {
      throw new Error(CHAT_DISABLED_MESSAGE);
    },
    async sendFile(_peer, file) {
      assertFileSize(file);
      throw new Error("file transfer is not available until a verified blob receiver is configured");
    },
    async listFriends() {
      throw new Error("the browser friend store is unavailable");
    },
    async listInbox(): Promise<InboxPanelInput> {
      const current = await openExistingNode();
      if (!current) throw new Error("create an identity before opening the inbox");
      const binding = peerKeyFromLegacyIrohNodeId(
        { transport: "iroh", node_id: current.node_id() },
        "legacy_ed25519_v1_verified",
      );
      if (!binding.ok) throw new Error("local identity key binding could not be verified");
      const now = Date.now();
      const store = inboxStoreFor(binding.peer_key);
      const registered = await store.registerApp(inboxAppEntry(app));
      if (!registered.ok) throw new Error(`inbox app registration failed: ${JSON.stringify(registered.error)}`);
      // this host grant is limited to the active app id, not sibling apps.
      const grants: AppGrantBody[] = [{
        app: app.id,
        scopes: [{ scope: { kind: "dataset", name: "inbox" }, verb: "read" }],
        granted_at: now,
        expires_at: null,
      }];
      const result = await loadInboxPanel(
        { app: app.id },
        now as UnixMillis,
        { unlisted: "deny" },
        grants,
        createExtRegistry(),
        DEFAULT_RECORD_LIMITS,
        inboxStoreForApp(store, app.id),
        100,
      );
      if (!result.ok) throw new Error(`inbox could not be loaded: ${JSON.stringify(result.error)}`);
      return {
        friends: cardList(result.value.friends ?? []),
        requests: cardList(result.value.requests ?? []),
        knocks: cardList(result.value.knocks ?? []),
        shares: cardList(result.value.shares ?? []),
        profile: cardList(result.value.profile ?? []),
      };
    },
    async subscribe() {
      throw new Error("browser friend events are unavailable without an authorized Friendz service");
    },
  };
}
