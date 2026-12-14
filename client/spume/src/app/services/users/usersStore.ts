import { createIdbPeerTrustStore } from "@freqhole/haruspex/identity";
import { unwrap } from "idb";
import { generateUUID } from "../../../utils/uuid";
import { initAppDB } from "../storage/db";
import { STORE_USERS, STORE_USER_PEER_NODES, type User, type UserPeerNode } from "../storage/types";

const peerTrust = createIdbPeerTrustStore<User, UserPeerNode>({
  openDatabase: async () => unwrap(await initAppDB()),
  userStoreName: STORE_USERS,
  nodeStoreName: STORE_USER_PEER_NODES,
  createUser: (username, role, now) => ({
    id: generateUUID(),
    username,
    role,
    api_key: null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    haruspex_user_id: null,
    metadata: null,
  }),
  createNode: (node_id, user_id, now) => ({
    node_id,
    user_id,
    instance_name: null,
    metadata: null,
    created_at: now,
    last_seen_at: null,
    deleted_at: null,
  }),
});

export const { allowPeer, findUserByNodeId, listPeerNodesWithUsers, removePeerNode } = peerTrust;
