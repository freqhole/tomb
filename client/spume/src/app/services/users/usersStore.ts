// shared "known peer identity" store - mirrors grimoire's users::{User,
// UserPeerNode} repository pattern (grimoire/src/users/repository.rs) as
// closely as idb allows, kept as two separate stores rather than
// flattened. multiple node IDs can refer to one user; this local store
// currently backs inbound controller trust in browser mode. it is not proof
// that linked node IDs belong to the same person.

import { initAppDB } from "../storage/db";
import { generateUUID } from "../../../utils/uuid";
import {
  STORE_USERS,
  STORE_USER_PEER_NODES,
  type PeerNodeWithUser,
  type User,
  type UserPeerNode,
  type UserRole,
} from "../storage/types";

function joinUserAndPeerNode(user: User, peerNode: UserPeerNode): PeerNodeWithUser {
  return {
    user_id: peerNode.user_id,
    node_id: peerNode.node_id,
    instance_name: peerNode.instance_name,
    created_at: peerNode.created_at,
    last_seen_at: peerNode.last_seen_at,
    username: user.username,
    role: user.role,
    deleted_at: peerNode.deleted_at,
    user_deleted_at: user.deleted_at,
  };
}

export async function getUser(userId: string): Promise<User | null> {
  const db = await initAppDB();
  return (await db.get(STORE_USERS, userId)) ?? null;
}

export async function createUser(input: { username: string; role: UserRole }): Promise<User> {
  const db = await initAppDB();
  const now = Date.now();
  const user: User = {
    id: generateUUID(),
    username: input.username,
    role: input.role,
    api_key: null,
    created_at: now,
    updated_at: now,
    deleted_at: null,
    haruspex_user_id: null,
    metadata: null,
  };
  await db.put(STORE_USERS, user);
  return user;
}

export async function updateUser(
  userId: string,
  patch: Partial<Pick<User, "username" | "role" | "metadata">>
): Promise<User | null> {
  const db = await initAppDB();
  const existing = (await db.get(STORE_USERS, userId)) as User | undefined;
  if (!existing) return null;
  const updated: User = { ...existing, ...patch, updated_at: Date.now() };
  await db.put(STORE_USERS, updated);
  return updated;
}

// browser-world hard-deletes for now (see docs/player-peer-trust-bridge-plan.md)
// - soft-delete columns are modeled for parity with grimoire but unused.
export async function deleteUser(userId: string): Promise<void> {
  const db = await initAppDB();
  await db.delete(STORE_USERS, userId);
}

export async function getPeerNode(nodeId: string): Promise<UserPeerNode | null> {
  const db = await initAppDB();
  return (await db.get(STORE_USER_PEER_NODES, nodeId)) ?? null;
}

export async function upsertPeerNode(
  userId: string,
  nodeId: string,
  instanceName: string | null = null
): Promise<UserPeerNode> {
  const db = await initAppDB();
  const existing = (await db.get(STORE_USER_PEER_NODES, nodeId)) as UserPeerNode | undefined;
  const peerNode: UserPeerNode = {
    node_id: nodeId,
    user_id: userId,
    instance_name: instanceName ?? existing?.instance_name ?? null,
    metadata: existing?.metadata ?? null,
    created_at: existing?.created_at ?? Date.now(),
    last_seen_at: existing?.last_seen_at ?? null,
    deleted_at: null,
  };
  await db.put(STORE_USER_PEER_NODES, peerNode);
  return peerNode;
}

export async function touchPeerNode(nodeId: string): Promise<void> {
  const db = await initAppDB();
  const existing = (await db.get(STORE_USER_PEER_NODES, nodeId)) as UserPeerNode | undefined;
  if (!existing) return;
  await db.put(STORE_USER_PEER_NODES, { ...existing, last_seen_at: Date.now() });
}

// remove the user only when no other node still refers to it.
export async function removePeerNode(nodeId: string): Promise<void> {
  const db = await initAppDB();
  const tx = db.transaction([STORE_USERS, STORE_USER_PEER_NODES], "readwrite");
  const nodes = tx.objectStore(STORE_USER_PEER_NODES);
  const peerNode = (await nodes.get(nodeId)) as UserPeerNode | undefined;
  if (peerNode) {
    await nodes.delete(nodeId);
    if ((await nodes.index("by_user_id").count(peerNode.user_id)) === 0) {
      await tx.objectStore(STORE_USERS).delete(peerNode.user_id);
    }
  }
  await tx.done;
}

export async function findUserByNodeId(nodeId: string): Promise<PeerNodeWithUser | null> {
  const db = await initAppDB();
  const peerNode = (await db.get(STORE_USER_PEER_NODES, nodeId)) as UserPeerNode | undefined;
  if (!peerNode) return null;
  const user = (await db.get(STORE_USERS, peerNode.user_id)) as User | undefined;
  if (!user) return null;
  return joinUserAndPeerNode(user, peerNode);
}

export async function listPeerNodesWithUsers(): Promise<PeerNodeWithUser[]> {
  const db = await initAppDB();
  const peerNodes = (await db.getAll(STORE_USER_PEER_NODES)) as UserPeerNode[];
  const users = (await db.getAll(STORE_USERS)) as User[];
  const usersById = new Map(users.map((u) => [u.id, u]));
  const joined: PeerNodeWithUser[] = [];
  for (const peerNode of peerNodes) {
    const user = usersById.get(peerNode.user_id);
    if (user) joined.push(joinUserAndPeerNode(user, peerNode));
  }
  return joined;
}

/** trust an existing node or create a separate local user for a new node. */
export async function allowPeer(
  nodeId: string,
  username: string,
  role: UserRole
): Promise<PeerNodeWithUser> {
  const db = await initAppDB();
  const tx = db.transaction([STORE_USERS, STORE_USER_PEER_NODES], "readwrite");
  const users = tx.objectStore(STORE_USERS);
  const nodes = tx.objectStore(STORE_USER_PEER_NODES);
  const existingPeerNode = (await nodes.get(nodeId)) as UserPeerNode | undefined;
  const existingUser = existingPeerNode
    ? ((await users.get(existingPeerNode.user_id)) as User | undefined)
    : undefined;
  const now = Date.now();
  const user: User = existingUser
    ? { ...existingUser, username, role, updated_at: now }
    : {
        id: generateUUID(),
        username,
        role,
        api_key: null,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        haruspex_user_id: null,
        metadata: null,
      };
  const peerNode: UserPeerNode = {
    node_id: nodeId,
    user_id: user.id,
    instance_name: existingPeerNode?.instance_name ?? null,
    metadata: existingPeerNode?.metadata ?? null,
    created_at: existingPeerNode?.created_at ?? now,
    last_seen_at: existingPeerNode?.last_seen_at ?? null,
    deleted_at: null,
  };
  await users.put(user);
  await nodes.put(peerNode);
  await tx.done;
  return joinUserAndPeerNode(user, peerNode);
}
