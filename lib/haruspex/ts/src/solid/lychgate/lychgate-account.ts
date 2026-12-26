import { createSignal, type Accessor } from "solid-js";
import {
  LychgateAccountSchema,
  type GroupMember,
  type GroupSummary,
  type LychgateAccount,
  type LychgateClient,
  type MemberAction,
} from "../../lychgate/client.js";

export interface LychgateAccountState {
  account: Accessor<LychgateAccount | null>;
  groups: Accessor<GroupSummary[]>;
  members: Accessor<GroupMember[] | null>;
  selectedGroup: Accessor<string | null>;
  loading: Accessor<boolean>;
  error: Accessor<string | null>;
  refresh(expectSession?: boolean): Promise<void>;
  selectGroup(group: string): Promise<void>;
  createGroup(name: string): Promise<void>;
  changeMember(identity: string, action: MemberAction): Promise<void>;
  logout(): Promise<void>;
}
export function createLychgateAccount(
  client: LychgateClient,
  onError: (error: unknown) => void,
): LychgateAccountState {
  const [account, setAccount] = createSignal<LychgateAccount | null>(null);
  const [groups, setGroups] = createSignal<GroupSummary[]>([]);
  const [members, setMembers] = createSignal<GroupMember[] | null>(null);
  const [selectedGroup, setSelectedGroup] = createSignal<string | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  async function run(action: () => Promise<void>) {
    if (loading()) return;
    setLoading(true);
    setError(null);
    try {
      await action();
    } catch (error) {
      setError(error instanceof Error ? error.message : "account request failed");
      onError(error);
    } finally {
      setLoading(false);
    }
  }
  async function loadGroups() {
    setMembers(null);
    setGroups([]);
    setGroups(await client.groups());
    const selected = selectedGroup();
    if (selected && groups().some((group) => group.id === selected && group.is_admin)) {
      setMembers(await client.members(selected));
    } else {
      setSelectedGroup(null);
      setMembers(null);
    }
  }
  async function refresh(expectSession = false) {
    await run(async () => {
      setAccount(null);
      setGroups([]);
      setSelectedGroup(null);
      setMembers(null);
      const who = await client.transport.whoami();
      if (!who.authenticated) {
        if (expectSession)
          throw new Error(
            "the lychgate did not establish a browser session; check its cookie/origin configuration",
          );
        return;
      }
      setAccount(LychgateAccountSchema.parse(who));
      await loadGroups();
    });
  }
  async function selectGroup(group: string) {
    await run(async () => {
      setSelectedGroup(group);
      setMembers(null);
      setMembers(await client.members(group));
    });
  }
  async function createGroup(name: string) {
    await run(async () => {
      const group = await client.createGroup(name);
      setSelectedGroup(group.id);
      await loadGroups();
    });
  }
  async function changeMember(identity: string, action: MemberAction) {
    await run(async () => {
      setMembers(null);
      const group = selectedGroup();
      if (!group) throw new Error("select a group");
      await client.changeMember(group, identity, action);
      await loadGroups();
    });
  }
  async function logout() {
    await run(async () => {
      await client.logout();
      setAccount(null);
      setGroups([]);
      setSelectedGroup(null);
      setMembers(null);
    });
  }
  return {
    account,
    groups,
    members,
    selectedGroup,
    loading,
    error,
    refresh,
    selectGroup,
    createGroup,
    changeMember,
    logout,
  };
}
