import { ChatReactionOverlay, ChatReactionPicker, ChatReactionRow, createMessageReaction, type ChatReactionRowProps } from "@freqhole/haruspex/solid/ui";
import { Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { EmojiFullPicker } from "@freqhole/haruspex/solid/ui/emoji-picker";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";
import { quickReactionOptions, reactionKeys, reactionOptions } from "./fixtures";

const meta = {
  title: "Components/Chat/Reactions",
  component: ChatReactionRow,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "reaction keys come from the host. chips and the picker only report onReact and onUnreact; counts do not change in the preview." } },
    haruspex: { flow: "F6", needs: ["peer.reactions"] },
  },
  args: {
    messageId: "r1",
    options: reactionOptions,
    onReact: fn(),
    onUnreact: fn(),
  },
} satisfies Meta<typeof ChatReactionRow>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: {
    docs: { description: { story: "the add chip opens the quick bar; \"more reactions\" swaps it for the full emoji picker from the opt-in emoji-picker subpath. its emoji data loads from a cdn." } },
  },
  render: args => {
    const reactions = createMessageReaction();
    return (
      <>
        <ChatReactionRow messageId={args.messageId} onReact={args.onReact} onOpenPicker={reactions.open} />
        <Show when={reactions.active()}>
          {active => (
            <ChatReactionOverlay
              messageId={active().messageId}
              anchor={active().anchor}
              returnFocusTo={active().trigger}
              quickOptions={quickReactionOptions}
              renderFullPicker={EmojiFullPicker}
              onReact={(messageId, key) => args.onReact?.(messageId, key)}
              onClose={reactions.close}
            />
          )}
        </Show>
      </>
    );
  },
};

const states = {
  "no reactions": { caption: "no reactions yet; only the add chip.", args: {} },
  "with reactions": {
    caption: "chips with counts.",
    args: { reactions: [{ key: reactionKeys["thumbs up"], count: 3, mine: false }, { key: reactionKeys.laughing, count: 1, mine: false }] },
  },
  "reacted by me": {
    caption: "the chips nancy added are highlighted.",
    args: { reactions: [{ key: reactionKeys["thumbs up"], count: 3, mine: true }, { key: reactionKeys.heart, count: 1, mine: false }] },
  },
  "read only": {
    caption: "without onReact and onUnreact the chips only show counts.",
    args: { reactions: [{ key: reactionKeys.eyes, count: 2, mine: false }], onReact: undefined, onUnreact: undefined },
  },
  "picker open": { caption: "the quick picker, with heart already picked.", args: { picker: true } },
} satisfies Record<string, { caption: string; args: Partial<ChatReactionRowProps & { picker?: boolean }> }>;

export const States: Story = statesStory(states, (args: ChatReactionRowProps & { picker?: boolean }) => args.picker
  ? <ChatReactionPicker options={reactionOptions} selected={[reactionKeys.heart]} onPick={fn()} onClose={fn()} />
  : <ChatReactionRow {...args} />);
