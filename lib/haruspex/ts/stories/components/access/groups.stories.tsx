import { AccessApproval, GroupDetail, GroupList, type AccessApprovalView, type GroupDetailView } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";

const club: GroupDetailView = {
  id: "record-club", name: "record club", role: "admin", description: "share listening notes and club playlists.",
  members: [{ person: people.irma, role: "admin" }, { person: people.sluggo, role: "member" }, { person: people.rollo, role: "member" }],
  invite: { person: people.fritzi, role: "member", grants: ["read club notes", "contribute to club playlists"] },
};

const meta = {
  title: "Components/Access/Groups",
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F10", previewOnly: true, needs: ["peer.groupAccess"], milestone: "FED1" } },
  args: { screen: "list", onOpen: fn(), onAction: fn(), onRoleChange: fn(), onDecision: fn() },
  render: args => {
    const [screen, setScreen] = createSignal<typeof args.screen>();
    const [inviteVisible, setInviteVisible] = createSignal(args.screen === "detail");
    const [leaving, setLeaving] = createSignal(args.screen === "leave");
    const [role, setRole] = createSignal<AccessApprovalView["role"]>("member");
    const [decision, setDecision] = createSignal<AccessApprovalView["decision"]>("pending");
    const [left, setLeft] = createSignal(false);
    return (
      <Show when={["detail", "leave"].includes(screen() ?? args.screen)} fallback={
        <GroupList groups={left() || args.screen === "empty" ? [] : [club]} onOpen={id => {
          args.onOpen(id);
          setScreen("detail");
        }} />
      }>
        <GroupDetail group={{ ...club, invite: inviteVisible() ? club.invite : undefined, leavePending: leaving() }} onAction={action => {
          args.onAction(action);
          if (action === "back") setScreen("list");
          if (action === "preview-invite") setInviteVisible(true);
          if (action === "invite" || action === "cancel-invite") setInviteVisible(false);
          if (action === "leave" || action === "cancel-leave") setLeaving(action === "leave");
          if (action === "confirm-leave") { setLeft(true); setScreen("list"); }
        }} joinRequests={
          <AccessApproval
            request={{ person: people.nancy, resource: club.name, message: "sluggo told me about the record club.", role: role(), roles: ["member", "admin"], decision: decision() }}
            onRoleChange={value => { args.onRoleChange(value); setRole(value); }}
            onDecision={(value, selected) => { args.onDecision(value, selected); setDecision(value); }}
          />
        } />
      </Show>
    );
  },
} satisfies Meta<{ screen: "list" | "empty" | "detail" | "leave" } &
  Pick<Parameters<typeof GroupList>[0], "onOpen"> & Pick<Parameters<typeof GroupDetail>[0], "onAction"> &
  Omit<Parameters<typeof AccessApproval>[0], "request">>;

export default meta;
type Story = StoryObj<typeof meta>;
export const List: Story = {};
export const Empty: Story = { args: { screen: "empty" } };
export const MembersAndInvite: Story = { args: { screen: "detail" } };
export const ConfirmLeave: Story = { args: { screen: "leave" } };
