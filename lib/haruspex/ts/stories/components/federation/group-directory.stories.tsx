import { AccessRequest, GroupDetail, GroupDirectory, type GroupDirectoryView } from "@freqhole/haruspex/solid/ui";
import { createSignal, Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { statesStory } from "../../_support/states";
import { club, directory } from "./fixtures";

const hidden: GroupDirectoryView = { ...directory, membership: false, entries: undefined };

type Args = Pick<Parameters<typeof GroupDirectory>[0], "model" | "onLeave"> &
  Pick<Parameters<typeof GroupDetail>[0], "onAction"> & Pick<Parameters<typeof AccessRequest>[0], "onSubmit"> &
  { requestStatus: Parameters<typeof AccessRequest>[0]["status"] };

function Directory(args: Args) {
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
        <AccessRequest resource={args.model.group.name} name={people.nancy.name} scope="group" status={status()}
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
}

const meta = {
  title: "Components/Federation/Group directory",
  component: GroupDirectory,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F19", needs: ["peer.groupDirectory", "peer.groupAccess", "peer.accessRequests"] } },
  args: { model: directory, requestStatus: "draft", onSubmit: fn(), onLeave: fn(), onAction: fn() },
  render: Directory,
} satisfies Meta<Args>;

export default meta;
type Story = StoryObj<typeof meta>;
export const Default: Story = {};

const states = {
  "members only": { caption: "a member sees the people and apps of a members-only directory and can leave.", args: {} },
  friends: { caption: "a directory visible to friends, seen by a non-member.", args: { model: { ...directory, membership: false, visibility: "friends" } } },
  listed: { caption: "a listed directory, seen by a non-member.", args: { model: { ...directory, membership: false, visibility: "listed" } } },
  "hidden, ask to join": { caption: "a non-member sees no entries and can knock to join.", args: { model: hidden } },
  "empty directory": { caption: "a directory with no people or apps yet.", args: { model: { ...directory, entries: { people: [], apps: [] } } } },
  "knock pending": { caption: "the knock is waiting for an admin.", args: { model: hidden, requestStatus: "pending" } },
  "knock denied": { caption: "an admin denied the knock.", args: { model: hidden, requestStatus: "denied" } },
  "knock expired": { caption: "the knock expired before a decision.", args: { model: hidden, requestStatus: "expired" } },
  "knock failed": { caption: "the knock could not be sent.", args: { model: hidden, requestStatus: "failed" } },
} satisfies Record<string, { caption: string; args: Partial<Args> }>;

export const States: Story = statesStory(states, Directory);
