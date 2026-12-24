import { AccessApproval, CreateGroup, GroupDetail, GroupList, type AccessApprovalView, type GroupDetailView } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { people } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";
import { club } from "./fixtures";

const meta = {
  title: "Components/Federation/Group admin",
  parameters: { haruspex: { flow: "F20", previewOnly: true, needs: ["peer.groupAccess", "peer.accessRequests", "peer.grantLifetime"] } },
  args: { screen: "manage", onCreate: fn(), onOpen: fn(), onAction: fn(), onMemberAction: fn(), onRoleChange: fn(), onLifetimeChange: fn(), onDecision: fn() },
  render: args => {
    const [group, setGroup] = createSignal<GroupDetailView | undefined>(args.screen === "create" || args.screen === "failed" ? undefined : club);
    const [open, setOpen] = createSignal(Boolean(group()));
    const [request, setRequest] = createSignal<AccessApprovalView>({
      person: people.nancy, scope: "group", resource: club.name, message: "sluggo told me about the record club.",
      roles: ["member", "admin"], role: "member", decision: args.screen === "expired" ? "expired" : "pending", lifetime: { kind: "never" },
    });
    return (
      <Show when={open() && group()} fallback={
        <>
          <Show when={!group()}>
            <CreateGroup open status={args.screen === "failed" ? "failed" : undefined} onCreate={draft => {
              args.onCreate(draft);
              const { description: bio, ...card } = draft;
              setGroup({ ...card, bio, id: "new-group", role: "admin", members: [{ person: people.rollo, role: "admin", lifetime: { kind: "never" } }] });
            }} />
          </Show>
          <GroupList groups={group() ? [group()!] : []} onOpen={id => { args.onOpen(id); setOpen(true); }} />
        </>
      }>{current => (
        <GroupDetail group={current()} onAction={action => {
          args.onAction(action);
          if (action === "back") setOpen(false);
          if (action === "preview-invite") setGroup({ ...current(), invite: { person: people.fritzi, role: "member", grants: ["read club notes"] } });
          if (action === "invite" || action === "cancel-invite") setGroup({ ...current(), invite: undefined });
          if (action === "leave" || action === "cancel-leave") setGroup({ ...current(), leavePending: action === "leave" });
          if (action === "confirm-leave") { setGroup(undefined); setOpen(false); }
        }} onMemberAction={(id, action) => {
          args.onMemberAction?.(id, action);
          setGroup({ ...current(), members: current().members.flatMap(member =>
            member.person.id !== id ? [member] : action === "remove" ? [] : [{ ...member, role: action.role }]) });
        }} joinRequests={
          <Show when={current().id === club.id}>
            <AccessApproval request={request()} onRoleChange={role => {
              args.onRoleChange(role); setRequest(value => ({ ...value, role }));
            }} onLifetimeChange={lifetime => {
              args.onLifetimeChange(lifetime); setRequest(value => ({ ...value, lifetime }));
            }} onDecision={(...result) => {
              args.onDecision(...result);
              const [decision, role, lifetime] = result;
              setRequest(value => ({ ...value, decision }));
              if (decision === "approved" && role !== "viewer") {
                setGroup({ ...current(), members: [...current().members, { person: people.nancy, role, lifetime, canManage: true }] });
              }
            }} />
          </Show>
        } />
      )}</Show>
    );
  },
} satisfies Meta<{
  screen: "manage" | "create" | "failed" | "expired";
} & Pick<Parameters<typeof CreateGroup>[0], "onCreate"> & Pick<Parameters<typeof GroupList>[0], "onOpen"> &
  Pick<Parameters<typeof GroupDetail>[0], "onAction" | "onMemberAction"> & Omit<Parameters<typeof AccessApproval>[0], "request">>;

export default meta;
type Story = StoryObj<typeof meta>;
export const ManageMembersAndJoinRequests: Story = {};
export const CreateAndOpen: Story = {
  args: { screen: "create" },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const name = "session archives";
    const bio = "trade recordings from late-night radio.";
    await userEvent.type(canvas.getByRole("textbox", { name: t("groups-name") }), name);
    await userEvent.type(canvas.getByRole("textbox", { name: t("groups-description") }), bio);
    await userEvent.click(canvas.getByRole("button", { name: t("groups-create") }));
    await userEvent.click(canvas.getByRole("button", { name: t("groups-open-group", { name }) }));
    await expect(canvas.getByRole("heading", { name })).toBeVisible();
    await expect(canvas.getByText(bio)).toBeVisible();
  },
};
export const CreateFailed: Story = { args: { screen: "failed" } };
export const ExpiredJoinRequest: Story = { args: { screen: "expired" } };
