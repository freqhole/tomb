// plain-object double for the lychgate account state that the group panel reads.
// accessors return fixed fixture data; commands resolve immediately unless
// overridden, so scenarios and stories can pass their own spies.

import type { GroupMember, GroupSummary, LychgateAccount } from "../../lychgate/client.js";
import type { LychgateAccountState } from "../../solid/lychgate/lychgate-account.js";

export interface LychgateAccountStateData {
  account?: LychgateAccount | null;
  groups?: GroupSummary[];
  members?: GroupMember[] | null;
  selectedGroup?: string | null;
  loading?: boolean;
  error?: string | null;
}

export type LychgateAccountStateCommands = Partial<
  Pick<LychgateAccountState, "refresh" | "selectGroup" | "createGroup" | "changeMember" | "logout">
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

/** builds a lychgate account state from fixed data, without a lychgate client. */
export function makeLychgateAccountState(
  data: LychgateAccountStateData = {},
  commands: LychgateAccountStateCommands = {},
): LychgateAccountState {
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
