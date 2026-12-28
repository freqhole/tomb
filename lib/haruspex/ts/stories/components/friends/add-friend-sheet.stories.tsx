import { AddFriendSheet, type AddFriendSheetProps } from "@freqhole/haruspex/solid/ui";
import { addFriendStage, addFriendStateFixtures as fixtures } from "@freqhole/haruspex/testing";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";

type Model = AddFriendSheetProps["model"];

const meta = {
  title: "Components/Friends/Add friend sheet",
  component: AddFriendSheet,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F2" } },
  args: {
    model: fixtures.composing,
    onTabChange: fn(),
    onIntroductionChange: fn(),
    onPeerIdChange: fn(),
    onSend: fn(),
    onNextAction: fn(),
  },
  render: args => {
    const [draft, setDraft] = createSignal<Partial<Model>>({});
    const change = (patch: Partial<Model>) => setDraft(before => ({ ...before, ...patch }));
    return (
      <main>
        <AddFriendSheet
          {...args}
          model={{ ...args.model, ...draft() }}
          onTabChange={tab => {
            args.onTabChange?.(tab);
            change({ tab });
          }}
          onIntroductionChange={introduction => {
            args.onIntroductionChange?.(introduction);
            change({ introduction });
          }}
          onPeerIdChange={peerId => {
            args.onPeerIdChange?.(peerId);
            change({ peerId });
          }}
        />
      </main>
    );
  },
} satisfies Meta<typeof AddFriendSheet>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: { docs: { description: { story: "review the disclosed profile and add an optional introduction; the tabs switch between a link, a peer id and nearby." } } },
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const nearby = canvas.getByRole("button", { name: t("friends-add-nearby") });
    const link = canvas.getByRole("button", { name: t("friends-add-link") });
    await userEvent.click(nearby);
    await expect(nearby).toHaveAttribute("aria-pressed", "true");
    await expect(getComputedStyle(nearby).borderBlockEndColor).not.toBe(getComputedStyle(link).borderBlockEndColor);
    await userEvent.click(canvas.getByRole("button", { name: t("friends-add-id") }));
    await expect(await canvas.findByRole("textbox", { name: t("friends-add-their-id") })).toBeEnabled();
    await userEvent.click(link);
    await expect(await canvas.findByText(t("friends-add-link-hint"))).toBeVisible();
  }),
};

const states = {
  composing: { caption: "review the disclosed profile and add an optional introduction.", args: {} },
  sending: { caption: "the request is being sent.", args: { model: fixtures.sending } },
  pending: { caption: "the sent request stays read-only while awaiting a response.", args: { model: addFriendStage.sluggo } },
  accepted: { caption: "the other person accepted the request.", args: { model: fixtures.accepted } },
  declined: { caption: "the other person declined the request.", args: { model: fixtures.declined } },
  expired: { caption: "the request expired.", args: { model: fixtures.expired } },
  "queued offline": { caption: "the request is queued until connectivity returns; retry and cancel report back to the host.", args: { model: fixtures["queued offline"] } },
};

export const States: Story = {
  ...statesStory(states, (args: AddFriendSheetProps) => <AddFriendSheet {...args} />),
  play: autoplay(async ({ args, canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const pending = inState(canvasElement, "pending");
    await expect(pending.getByRole("textbox", { name: t("friends-add-their-id") })).toHaveAttribute("readonly");
    await expect(pending.getByRole("textbox", { name: `${t("friends-add-introduction")} ${t("friends-add-optional")}` })).toHaveAttribute("readonly");
    await expect(pending.getByRole("button", { name: t("friends-add-send") })).toBeDisabled();
    const offline = inState(canvasElement, "queued offline");
    await expect(offline.getByRole("status")).toHaveTextContent("queued offline");
    await userEvent.click(offline.getByRole("button", { name: "retry" }));
    await expect(args.onNextAction).toHaveBeenCalledWith("retry");
  }),
};
