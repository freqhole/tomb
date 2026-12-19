export interface StoredPeerUser {
  id: string;
  username: string;
  role: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

export interface StoredPeerNode {
  node_id: string;
  user_id: string;
  instance_name: string | null;
  created_at: number;
  last_seen_at: number | null;
  deleted_at: number | null;
}

export type PeerTrustSummary<Role extends string> = Pick<
  StoredPeerNode,
  "node_id" | "user_id" | "instance_name" | "created_at" | "last_seen_at" | "deleted_at"
> & {
  username: string;
  role: Role;
  user_deleted_at: number | null;
};

export function createPeerTrustSchema(
  db: IDBDatabase,
  userStoreName: string,
  nodeStoreName: string,
): void {
  if (!db.objectStoreNames.contains(userStoreName)) {
    const users = db.createObjectStore(userStoreName, { keyPath: "id" });
    users.createIndex("by_username", "username");
    users.createIndex("by_created_at", "created_at");
  }
  if (!db.objectStoreNames.contains(nodeStoreName)) {
    const nodes = db.createObjectStore(nodeStoreName, { keyPath: "node_id" });
    nodes.createIndex("by_user_id", "user_id");
    nodes.createIndex("by_created_at", "created_at");
  }
}

function join<User extends StoredPeerUser>(
  user: User,
  node: StoredPeerNode,
): PeerTrustSummary<User["role"]> {
  return {
    user_id: node.user_id,
    node_id: node.node_id,
    instance_name: node.instance_name,
    created_at: node.created_at,
    last_seen_at: node.last_seen_at,
    username: user.username,
    role: user.role,
    deleted_at: node.deleted_at,
    user_deleted_at: user.deleted_at,
  };
}

export function createIdbPeerTrustStore<
  User extends StoredPeerUser,
  Node extends StoredPeerNode,
>(options: {
  openDatabase: () => Promise<IDBDatabase>;
  userStoreName: string;
  nodeStoreName: string;
  createUser: (username: string, role: User["role"], now: number) => User;
  createNode: (nodeId: string, userId: string, now: number) => Node;
}) {
  async function transaction<T>(
    mode: IDBTransactionMode,
    operation: (
      users: IDBObjectStore,
      nodes: IDBObjectStore,
      setResult: (value: T) => void,
      guarded: (callback: () => void) => void,
    ) => void,
  ): Promise<T> {
    const db = await options.openDatabase();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction([options.userStoreName, options.nodeStoreName], mode);
      let result: T;
      let failure: unknown;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(failure ?? tx.error ?? new Error("peer trust transaction aborted"));
      tx.onerror = () => reject(failure ?? tx.error ?? new Error("peer trust transaction failed"));
      const guarded = (callback: () => void) => {
        try {
          callback();
        } catch (error) {
          failure = error;
          tx.abort();
        }
      };
      guarded(() =>
        operation(
          tx.objectStore(options.userStoreName),
          tx.objectStore(options.nodeStoreName),
          (value) => {
            result = value;
          },
          guarded,
        ),
      );
    });
  }

  return {
    findUserByNodeId(nodeId: string): Promise<PeerTrustSummary<User["role"]> | null> {
      return transaction("readonly", (users, nodes, setResult, guarded) => {
        const request = nodes.get(nodeId);
        request.onsuccess = () =>
          guarded(() => {
            const node = request.result as Node | undefined;
            if (!node) return setResult(null);
            const userRequest = users.get(node.user_id);
            userRequest.onsuccess = () =>
              guarded(() => {
                const user = userRequest.result as User | undefined;
                setResult(user ? join(user, node) : null);
              });
          });
      });
    },

    listPeerNodesWithUsers(): Promise<PeerTrustSummary<User["role"]>[]> {
      return transaction("readonly", (users, nodes, setResult, guarded) => {
        const userRequest = users.getAll();
        const nodeRequest = nodes.getAll();
        nodeRequest.onsuccess = () =>
          guarded(() => {
            const byId = new Map((userRequest.result as User[]).map((user) => [user.id, user]));
            const result: PeerTrustSummary<User["role"]>[] = [];
            for (const node of nodeRequest.result as Node[]) {
              const user = byId.get(node.user_id);
              if (user) result.push(join(user, node));
            }
            setResult(result);
          });
      });
    },

    allowPeer(
      nodeId: string,
      username: string,
      role: User["role"],
    ): Promise<PeerTrustSummary<User["role"]>> {
      return transaction("readwrite", (users, nodes, setResult, guarded) => {
        const nodeRequest = nodes.get(nodeId);
        nodeRequest.onsuccess = () =>
          guarded(() => {
            const existingNode = nodeRequest.result as Node | undefined;
            const write = (existingUser: User | undefined) => {
              const now = Date.now();
              const user = existingUser
                ? { ...existingUser, username, role, updated_at: now }
                : options.createUser(username, role, now);
              const node = existingNode
                ? { ...existingNode, user_id: user.id, deleted_at: null }
                : options.createNode(nodeId, user.id, now);
              users.put(user);
              nodes.put(node);
              setResult(join(user, node));
            };
            if (!existingNode) return write(undefined);
            const userRequest = users.get(existingNode.user_id);
            userRequest.onsuccess = () =>
              guarded(() => write(userRequest.result as User | undefined));
          });
      });
    },

    removePeerNode(nodeId: string): Promise<void> {
      return transaction("readwrite", (users, nodes, _setResult, guarded) => {
        const request = nodes.get(nodeId);
        request.onsuccess = () =>
          guarded(() => {
            const node = request.result as Node | undefined;
            if (!node) return;
            nodes.delete(nodeId);
            const count = nodes.index("by_user_id").count(node.user_id);
            count.onsuccess = () =>
              guarded(() => {
                if (count.result === 0) users.delete(node.user_id);
              });
          });
      });
    },
  };
}
