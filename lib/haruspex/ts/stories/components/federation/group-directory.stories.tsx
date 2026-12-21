import { AccessRequest, GroupDetail, GroupDirectory, type GroupDirectoryView } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { club, directory } from "./fixtures";

const hidden: GroupDirectoryView = { ...directory, membership: false, entries: undefined };

const meta = {
  title: "Components/Federation/Group directory",
  component: GroupDirectory,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F19", previewOnly: true, needs: ["peer.groupDirectory", "peer.groupAccess", "peer.accessRequests", "peer.versionPolicy", "peer.extensionSupport"], milestone: "FED1" } },
  args: { model: directory, requestStatus: "draft", onSubmit: fn(), onLeave: fn(), onAction: fn() },
  render: args => {
    const [status, setStatus] = createSignal(args.requestStatus);
    const [leaving, setLeaving] = createSignal(false);
    const [left, setLeft] = createSignal(false);
    const model = (): GroupDirectoryView => left()
      ? { ...args.model, membership: false, entries: args.model.visibility === "members" ? undefined : args.model.entries && {
        ...args.model.entries, people: args.model.entries.people.filter(person => person.id !== people.nancy.id),
      } }
      : args.model;
    return (
      <Show when={leaving()} fallback={
        <GroupDirectory model={model()} onLeave={() => { args.onLeave(); setLeaving(true); }} joinRequest={
          <AccessRequest resource={args.model.group} name={people.nancy.name} scope="group" status={status()}
            onSubmit={(name, message) => { args.onSubmit(name, message); setStatus("pending"); }} />
        } />
      }>
        <GroupDetail group={{ ...club, role: "member", leavePending: true }} onAction={action => {
          args.onAction(action);
          if (action === "confirm-leave") setLeft(true);
          setLeaving(false);
        }} />
      </Show>
    );
  },
} satisfies Meta<Pick<Parameters<typeof GroupDirectory>[0], "model" | "onLeave"> &
  Pick<Parameters<typeof GroupDetail>[0], "onAction"> & Pick<Parameters<typeof AccessRequest>[0], "onSubmit"> &
  { requestStatus: Parameters<typeof AccessRequest>[0]["status"] }>;

export default meta;
type Story = StoryObj<typeof meta>;
export const MembersOnly: Story = {};
export const Friends: Story = { args: { model: { ...directory, membership: false, visibility: "friends" } } };
export const Listed: Story = { args: { model: { ...directory, membership: false, visibility: "listed" } } };
export const HiddenAskToJoin: Story = { args: { model: hidden } };
export const EmptyDirectory: Story = { args: { model: { ...directory, entries: { people: [], apps: [] } } } };
export const KnockPending: Story = { args: { model: hidden, requestStatus: "pending" } };
export const KnockDenied: Story = { args: { model: hidden, requestStatus: "denied" } };
export const KnockExpired: Story = { args: { model: hidden, requestStatus: "expired" } };
export const KnockFailed: Story = { args: { model: hidden, requestStatus: "failed" } };
