import {
  createIdbIdentityStore,
  ed25519Signer,
  type P2PIdentity,
} from "@freqhole/haruspex/identity";
import {
  createPeer,
  createPeerSocialSnapshot,
  randomIds,
  systemClock,
  type Peer,
} from "@freqhole/haruspex/peer";
import { createIndexedDbSocialStore } from "@freqhole/haruspex/social";
import { createMiddenTransport, peerKeyFromNodeId } from "@freqhole/haruspex/transport";
import { MiddenNode, MiddenNodeOptions } from "@freqhole/midden";

const IDENTITY_DATABASE = "hello-pwa-identity";
const IDENTITY_STORE = createIdbIdentityStore({
  databaseName: IDENTITY_DATABASE,
  storeName: "identity",
});

function nodeOptions(secretKey?: Uint8Array): MiddenNodeOptions {
  const options = new MiddenNodeOptions();
  if (secretKey) options.secret_key = secretKey;
  options.extra_alpns = ["haruspex/1"];
  return options;
}

interface OpenIdentity {
  identity: P2PIdentity;
  firstRunNode?: MiddenNode;
}

async function openIdentity(): Promise<OpenIdentity> {
  const open = async (): Promise<OpenIdentity> => {
    const saved = await IDENTITY_STORE.get();
    if (saved) return { identity: saved };

    const node = await MiddenNode.create_with_options(nodeOptions());
    const identity = {
      secret_key: node.secret_key(),
      node_id: node.node_id(),
      created_at: Date.now(),
    };
    await IDENTITY_STORE.set(identity);
    return { identity, firstRunNode: node };
  };

  if (!navigator.locks) {
    throw new Error("identity creation is unavailable because this browser cannot coordinate tabs safely");
  }
  return navigator.locks.request("hello-pwa-identity", open);
}

async function startMidden(identity: P2PIdentity, firstRunNode?: MiddenNode): Promise<MiddenNode> {
  const node = firstRunNode ?? await MiddenNode.create_with_options(nodeOptions(identity.secret_key));
  if (node.node_id() !== identity.node_id) {
    throw new Error("saved identity key does not match its node id");
  }
  return node;
}

export async function openPeer(): Promise<Peer> {
  // 1. load the browser's IndexedDB identity, creating one on first launch.
  const { identity, firstRunNode } = await openIdentity();

  // 2. start midden from that identity's secret key; first launch already has its newly created node.
  const node = await startMidden(identity, firstRunNode);
  const key = peerKeyFromNodeId(node.node_id());
  if (key === undefined) throw new Error("midden node key has no registered haruspex key mapping");

  // 3. the signer and transport use the same registered key that the node proves.
  const signer = ed25519Signer(node.secret_key());
  if (signer.key !== key) throw new Error("midden secret key does not match its node id");

  const transport = createMiddenTransport({ node, self: key });

  // 4. this IndexedDB social store is the peer's own store, isolated by identity and browser origin.
  const store = createIndexedDbSocialStore(
    `hello-pwa-social-v1-${key}`,
    createPeerSocialSnapshot(key),
  );

  // 5. createPeer owns request handling, snapshots, subscriptions and the ready-made panel API.
  return createPeer({
    identity: { key, card: { displayName: `hello-${node.node_id().slice(0, 8)}`, bio: "" } },
    store,
    transport,
    signer,
    clock: systemClock,
    ids: randomIds,
    // 6. reachability defaults to friends; choose "nobody" to refuse all incoming friend requests.
    reachability: "friends",
    // presence defaults to friends; choose "nobody" to hide online status from every peer.
    presence: { audience: "friends" },
  });
}
