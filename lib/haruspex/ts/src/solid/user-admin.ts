import { createSignal, onCleanup } from "solid-js";

export interface UserAdminClient<User, Peer, Knock, Invite> {
  listUsers(): Promise<User[]>;
  listPeers(): Promise<Peer[]>;
  listKnocks(): Promise<Knock[]>;
  listInvites(): Promise<Invite[]>;
  updateRole(userId: string, role: string): Promise<void>;
  deleteUser(userId: string): Promise<void>;
  hardDeleteUser(userId: string): Promise<void>;
  restoreUser(userId: string): Promise<void>;
  generateAccountLink(userId: string): Promise<string>;
  generateInvite(): Promise<void>;
  revokeInvite(code: string): Promise<void>;
  revokeAllInvites(): Promise<void>;
  updateInviteRole(code: string, role: string): Promise<void>;
  removePeer(userId: string, nodeId: string): Promise<void>;
  restorePeer(userId: string, nodeId: string): Promise<void>;
  hardDeletePeer(nodeId: string): Promise<void>;
}

export function createUserAdmin<User, Peer, Knock, Invite>() {
  type Client = UserAdminClient<User, Peer, Knock, Invite>;
  const [users, setUsers] = createSignal<User[]>([]);
  const [peers, setPeers] = createSignal<Peer[]>([]);
  const [knocks, setKnocks] = createSignal<Knock[]>([]);
  const [invites, setInvites] = createSignal<Invite[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [invitesLoading, setInvitesLoading] = createSignal(true);
  const [error, setError] = createSignal<string | null>(null);
  let client: Client | undefined;
  let generation = 0;
  let usersRequest = 0;
  let peersRequest = 0;
  let invitesRequest = 0;

  onCleanup(() => {
    generation++;
  });

  function report(cause: unknown, current: number) {
    if (generation === current) setError(cause instanceof Error ? cause.message : String(cause));
  }

  async function loadUsers(current: number, target: Client) {
    const request = ++usersRequest;
    setLoading(true);
    try {
      const result = await target.listUsers();
      if (current === generation && request === usersRequest) setUsers(() => result);
    } catch (cause) {
      if (request === usersRequest) report(cause, current);
    } finally {
      if (current === generation && request === usersRequest) setLoading(false);
    }
  }

  async function loadPeers(current: number, target: Client) {
    const request = ++peersRequest;
    const [peerList, knockList] = await Promise.allSettled([
      Promise.resolve().then(() => target.listPeers()),
      Promise.resolve().then(() => target.listKnocks()),
    ]);
    if (current !== generation || request !== peersRequest) return;
    if (peerList.status === "fulfilled") setPeers(() => peerList.value);
    else report(peerList.reason, current);
    if (knockList.status === "fulfilled") setKnocks(() => knockList.value);
    else report(knockList.reason, current);
  }

  async function loadInvites(current: number, target: Client) {
    const request = ++invitesRequest;
    setInvitesLoading(true);
    try {
      const result = await target.listInvites();
      if (current === generation && request === invitesRequest) setInvites(() => result);
    } catch (cause) {
      if (request === invitesRequest) report(cause, current);
    } finally {
      if (current === generation && request === invitesRequest) setInvitesLoading(false);
    }
  }

  async function selectTarget(target: Client) {
    const current = ++generation;
    client = target;
    setUsers([]);
    setPeers([]);
    setKnocks([]);
    setInvites([]);
    setError(null);
    await Promise.all([
      loadUsers(current, target),
      loadPeers(current, target),
      loadInvites(current, target),
    ]);
  }

  async function run<T>(
    action: (target: Client) => Promise<T>,
    refresh: (current: number, target: Client) => Promise<void>,
  ): Promise<T | undefined> {
    const target = client;
    if (!target) throw new Error("select an admin target first");
    const current = generation;
    setError(null);
    try {
      const result = await action(target);
      if (current !== generation) return undefined;
      await refresh(current, target);
      return current === generation ? result : undefined;
    } catch (cause) {
      report(cause, current);
      return undefined;
    }
  }

  return {
    users,
    peers,
    knocks,
    invites,
    loading,
    invitesLoading,
    error,
    selectTarget,
    updateRole: (userId: string, role: string) =>
      run((target) => target.updateRole(userId, role), loadUsers),
    deleteUser: (userId: string) => run((target) => target.deleteUser(userId), loadUsers),
    hardDeleteUser: (userId: string) => run((target) => target.hardDeleteUser(userId), loadUsers),
    restoreUser: (userId: string) => run((target) => target.restoreUser(userId), loadUsers),
    generateAccountLink: (userId: string) =>
      run((target) => target.generateAccountLink(userId), loadInvites),
    generateInvite: () => run((target) => target.generateInvite(), loadInvites),
    revokeInvite: (code: string) => run((target) => target.revokeInvite(code), loadInvites),
    revokeAllInvites: () => run((target) => target.revokeAllInvites(), loadInvites),
    updateInviteRole: (code: string, role: string) =>
      run((target) => target.updateInviteRole(code, role), loadInvites),
    removePeer: (userId: string, nodeId: string) =>
      run((target) => target.removePeer(userId, nodeId), loadPeers),
    restorePeer: (userId: string, nodeId: string) =>
      run((target) => target.restorePeer(userId, nodeId), loadPeers),
    hardDeletePeer: (nodeId: string) => run((target) => target.hardDeletePeer(nodeId), loadPeers),
  };
}
