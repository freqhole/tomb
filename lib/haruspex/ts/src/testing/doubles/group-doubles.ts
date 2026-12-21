// plain-object double for the hub account state that the group panel reads.
// accessors return fixed fixture data; commands resolve immediately unless
// overridden, so scenarios and stories can pass their own spies.

import type { GroupMember, GroupSummary, HubAccount } from "../../hub/client.js";
import type { HubAccountState } from "../../solid/hub/hub-account.js";

export interface HubAccountStateData {
  account?: HubAccount | null;
  groups?: GroupSummary[];
  members?: GroupMember[] | null;
  selectedGroup?: string | null;
  loading?: boolean;
  error?: string | null;
}

export type HubAccountStateCommands = Partial<
  Pick<HubAccountState, "refresh" | "selectGroup" | "createGroup" | "changeMember" | "logout">
>;

/** creates a deterministic group summary; every field is overridable. */
export function makeGroupSummary(overrides: Partial<GroupSummary> = {}): GroupSummary {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    name: "listening club",
    color: null,
    created_at: 1_700_000_000,
    is_admin: false,
    ...overrides,
  };
}

/** creates a deterministic group member; every field is overridable. */
export function makeGroupMember(overrides: Partial<GroupMember> = {}): GroupMember {
  return {
    identity_id: "00000000-0000-4000-8000-0000000000a1",
    username: "nancy",
    is_admin: false,
    ...overrides,
  };
}

/** builds a hub account state from fixed data, without a hub client. */
export function makeHubAccountState(
  data: HubAccountStateData = {},
  commands: HubAccountStateCommands = {},
): HubAccountState {
  const resolved = () => Promise.resolve();
  return {
    account: () => data.account ?? null,
    groups: () => data.groups ?? [],
    members: () => data.members ?? null,
    selectedGroup: () => data.selectedGroup ?? null,
    loading: () => data.loading ?? false,
    error: () => data.error ?? null,
    refresh: commands.refresh ?? resolved,
    selectGroup: commands.selectGroup ?? resolved,
    createGroup: commands.createGroup ?? resolved,
    changeMember: commands.changeMember ?? resolved,
    logout: commands.logout ?? resolved,
  };
}
