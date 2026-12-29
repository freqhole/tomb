import { AddFriendSheet, type AddFriendSheetProps } from "@freqhole/haruspex/solid/ui";
import { addFriendStage, addFriendStateFixtures as fixtures } from "@freqhole/haruspex/testing";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";

type Model = AddFriendSheetProps["model"];

// keeps what the person types, so send enables like it does in the app.
function Live(args: AddFriendSheetProps) {
  const [draft, setDraft] = createSignal<Partial<Model>>({});
  const change = (patch: Partial<Model>) => setDraft(before => ({ ...before, ...patch }));
  return (
    <AddFriendSheet
      {...args}
      model={{ ...args.model, ...draft() }}
      onIntroductionChange={introduction => {
        args.onIntroductionChange?.(introduction);
        change({ introduction });
      }}
      onPeerIdChange={args.onPeerIdChange && (peerId => {
        args.onPeerIdChange?.(peerId);
        change({ peerId });
      })}
    />
  );
}

const meta = {
  title: "Components/Friends/Add friend sheet",
  component: AddFriendSheet,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F2" } },
  args: {
    model: fixtures.composing,
    onIntroductionChange: fn(),
    onPeerIdChange: fn(),
    onSend: fn(),
    onCancel: fn(),
    onNextAction: fn(),
  },
  render: args => <main><Live {...args} /></main>,
} satisfies Meta<typeof AddFriendSheet>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  args: { model: { ...fixtures.composing, person: undefined, peerId: "" } },
  parameters: { docs: { description: { story: "paste or scan a peer id and write an introduction." } } },
  play: autoplay(async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const id = within(canvasElement).getByRole("textbox", { name: t("friends-add-their-id") });
    await userEvent.type(id, "nancy");
    await expect(args.onPeerIdChange).toHaveBeenLastCalledWith("nancy");
  }),
};

const states = {
  composing: { caption: "opened from someone's shared profile or a member list: their card and id are filled in and the id cannot change; write an introduction.", args: { onPeerIdChange: undefined } },
  sending: { caption: "the request is being sent.", args: { model: fixtures.sending } },
  pending: { caption: "the sent request stays read-only while awaiting a response.", args: { model: addFriendStage.sluggo } },
  accepted: { caption: "the other person accepted the request.", args: { model: fixtures.accepted } },
  declined: { caption: "the other person declined the request.", args: { model: fixtures.declined } },
  expired: { caption: "the request expired.", args: { model: fixtures.expired } },
  "queued offline": { caption: "the request is queued until connectivity returns; retry and cancel report back to the host.", args: { model: fixtures["queued offline"] } },
};

export const States: Story = {
  ...statesStory(states, (args: AddFriendSheetProps) => <Live {...args} />),
  play: autoplay(async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const known = inState(canvasElement, "composing");
    await expect(known.getByRole("textbox", { name: t("friends-add-their-id") })).toHaveAttribute("readonly");
    await expect(known.queryByRole("button", { name: t("friends-add-scan") })).toBeNull();
    await expect(known.getByRole("textbox", { name: t("friends-add-introduction") })).toHaveAttribute("placeholder", t("friends-add-introduction-placeholder-named", { name: "sluggo" }));
    await userEvent.type(known.getByRole("textbox", { name: t("friends-add-introduction") }), "hi from the listening nights");
    await expect(known.getByRole("button", { name: t("friends-add-send") })).toBeEnabled();
    const sending = inState(canvasElement, "sending");
    await expect(sending.getByRole("textbox", { name: t("friends-add-introduction") })).toHaveAttribute("readonly");
    await expect(sending.queryByRole("button", { name: t("friends-add-scan") })).toBeNull();
    const pending = inState(canvasElement, "pending");
    await expect(pending.getByRole("textbox", { name: t("friends-add-their-id") })).toHaveAttribute("readonly");
    await expect(pending.getByRole("textbox", { name: t("friends-add-introduction") })).toHaveAttribute("readonly");
    await expect(pending.getByRole("button", { name: t("friends-add-send") })).toBeDisabled();
    const offline = inState(canvasElement, "queued offline");
    await expect(offline.getByRole("status")).toHaveTextContent("queued offline");
    await userEvent.click(offline.getByRole("button", { name: "retry" }));
    await expect(args.onNextAction).toHaveBeenCalledWith("retry");
  }),
};
