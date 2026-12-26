import { defaultUiTranslator } from "@freqhole/haruspex/i18n";
import { HxGroupPanel, type HxGroupPanelProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { action } from "storybook/actions";
import { fn } from "storybook/test";

type GroupState = HxGroupPanelProps["state"];
type GroupSummary = ReturnType<GroupState["groups"]>[number];
type GroupMember = NonNullable<ReturnType<GroupState["members"]>>[number];

function groupAction<Name extends "selectGroup" | "createGroup" | "changeMember">(name: Name) {
  const log = action(name);
  return fn((...args: Parameters<GroupState[Name]>): Promise<void> => {
    log(...args);
    return Promise.resolve();
  }).mockName(name);
}

const commands = {
  refresh: fn<GroupState["refresh"]>(() => Promise.resolve()).mockName("refresh"),
  selectGroup: groupAction("selectGroup"),
  createGroup: groupAction("createGroup"),
  changeMember: groupAction("changeMember"),
  logout: fn<GroupState["logout"]>(() => Promise.resolve()).mockName("logout"),
};

const memberGroups: GroupSummary[] = [
  { id: "00000000-0000-4000-8000-000000000001", name: "listening club", color: null, created_at: 1_700_000_000, is_admin: false },
  { id: "00000000-0000-4000-8000-000000000002", name: "tape traders", color: null, created_at: 1_700_000_100, is_admin: false },
];

const adminGroups: GroupSummary[] = [
  { id: "00000000-0000-4000-8000-000000000003", name: "basement shows", color: null, created_at: 1_700_000_200, is_admin: true },
  { id: "00000000-0000-4000-8000-000000000001", name: "listening club", color: null, created_at: 1_700_000_000, is_admin: false },
];

const members: GroupMember[] = [
  { identity_id: "00000000-0000-4000-8000-0000000000a1", username: "nancy", is_admin: true },
  { identity_id: "00000000-0000-4000-8000-0000000000a2", username: "sluggo", is_admin: false },
  { identity_id: "00000000-0000-4000-8000-0000000000a3", username: null, is_admin: false },
];

// a plain object standing in for createLychgateAccount; accessors return fixed data
// and every command is a named spy.
function lychgateAccount(groups: GroupSummary[], groupMembers: GroupMember[] | null, loading: boolean, error: string | null): GroupState {
  return {
    account: () => ({ authenticated: true, userId: "00000000-0000-4000-8000-0000000000a1", username: "nancy" }),
    groups: () => groups,
    members: () => groupMembers,
    selectedGroup: () => groupMembers ? groups.find(group => group.is_admin)?.id ?? null : null,
    loading: () => loading,
    error: () => error,
    ...commands,
  };
}

const meta = {
  title: "Components/Access/Group panel",
  component: HxGroupPanel,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F10", needs: [] } },
  args: {
    state: lychgateAccount(memberGroups, null, false, null),
  },
} satisfies Meta<typeof HxGroupPanel>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {
  name: "empty",
  args: { state: lychgateAccount([], null, false, null) },
  parameters: { docs: { description: { story: "no groups yet; only the create form shows." } }, haruspex: { flow: "F10", needs: [] } },
};
export const Member: Story = {
  name: "member",
  parameters: { docs: { description: { story: "groups you belong to without admin rights; each shows a member label." } }, haruspex: { flow: "F10", needs: [] } },
};
export const Admin: Story = {
  name: "admin",
  args: { state: lychgateAccount(adminGroups, null, false, null) },
  parameters: { docs: { description: { story: "a group you administer offers a manage button beside groups you only belong to." } }, haruspex: { flow: "F10", needs: [] } },
};
export const MemberList: Story = {
  name: "member list",
  args: { state: lychgateAccount(adminGroups, members, false, null) },
  parameters: { docs: { description: { story: "an admin managing a group: add a member, promote, demote or remove. a member without a username falls back to their id." } }, haruspex: { flow: "F10", needs: [] } },
};
export const Loading: Story = {
  name: "loading",
  args: { state: lychgateAccount(adminGroups, members, true, null) },
  parameters: { docs: { description: { story: "a hub call is in flight; every action is disabled until it settles." } }, haruspex: { flow: "F10", needs: [] } },
};
export const Failed: Story = {
  name: "error",
  args: { state: lychgateAccount(memberGroups, null, false, defaultUiTranslator("lychgate-connection-failed")) },
  parameters: { docs: { description: { story: "the group panel announces the hub error and keeps the available groups visible." } }, haruspex: { flow: "F10", needs: [] } },
};
