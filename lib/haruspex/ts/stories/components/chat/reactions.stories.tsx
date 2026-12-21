import { ChatReactionOverlay, ChatReactionPicker, ChatReactionRow, createMessageReaction } from "@freqhole/haruspex/solid/ui";
import { Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { EmojiFullPicker } from "@freqhole/haruspex/solid/ui/emoji-picker";
import { fn } from "storybook/test";
import { quickReactionOptions, reactionKeys, reactionOptions, translateReactions } from "./fixtures";

const meta = {
  title: "Components/Chat/Reactions",
  component: ChatReactionRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "reaction keys come from the host. chips and the picker only report onReact and onUnreact; counts do not change in the preview." } },
    haruspex: { flow: "F6", previewOnly: true, needs: ["peer.reactions"] },
  },
  args: {
    messageId: "r1",
    options: reactionOptions,
    translate: translateReactions,
    onReact: fn(),
    onUnreact: fn(),
  },
} satisfies Meta<typeof ChatReactionRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NoReactions: Story = { name: "no reactions" };
export const WithReactions: Story = {
  name: "with reactions",
  args: { reactions: [{ key: reactionKeys["thumbs up"], count: 3, mine: false }, { key: reactionKeys.laughing, count: 1, mine: false }] },
};
export const ReactedByMe: Story = {
  name: "reacted by me",
  args: { reactions: [{ key: reactionKeys["thumbs up"], count: 3, mine: true }, { key: reactionKeys.heart, count: 1, mine: false }] },
};
export const ReadOnly: Story = {
  name: "read only",
  args: { reactions: [{ key: reactionKeys.eyes, count: 2, mine: false }], onReact: undefined, onUnreact: undefined },
};
export const PickerOpen: Story = {
  name: "picker open",
  render: args => (
    <ChatReactionPicker options={reactionOptions} selected={[reactionKeys.heart]} translate={args.translate} onPick={fn()} onClose={fn()} />
  ),
};
export const FullReactionPicker: Story = {
  name: "full reaction picker",
  parameters: {
    docs: { description: { story: "the add chip opens the quick bar; \"more reactions\" swaps it for the full emoji picker from the opt-in emoji-picker subpath. its emoji data loads from a cdn." } },
  },
  render: args => {
    const reactions = createMessageReaction();
    return (
      <>
        <ChatReactionRow messageId={args.messageId} translate={args.translate} onReact={args.onReact} onOpenPicker={reactions.open} />
        <Show when={reactions.active()}>
          {active => (
            <ChatReactionOverlay
              messageId={active().messageId}
              anchor={active().anchor}
              returnFocusTo={active().trigger}
              quickOptions={quickReactionOptions}
              renderFullPicker={EmojiFullPicker}
              translate={args.translate}
              onReact={(messageId, key) => args.onReact?.(messageId, key)}
              onClose={reactions.close}
            />
          )}
        </Show>
      </>
    );
  },
};
