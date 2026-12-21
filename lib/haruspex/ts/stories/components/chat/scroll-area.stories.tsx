import { ChatMessageList, ChatScrollArea, type ChatMessageDay } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { burstMessages, translateMessages, translateScroll } from "./fixtures";

interface ScrollArgs {
  extra: number;
  onJumpToLatest: () => void;
}

const lateMessage = (index: number) => ({
  id: `late-${index}`, direction: "theirs" as const, sender: "sluggo", text: `one more thing (${index + 1})`, timeLabel: "6:30 pm",
});

const withExtra = (extra: number): readonly ChatMessageDay[] => [
  { ...burstMessages[0], messages: [...burstMessages[0].messages, ...Array.from({ length: extra }, (_, index) => lateMessage(index))] },
];

const meta = {
  title: "Components/Chat/Scroll area",
  component: ChatScrollArea,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "keeps the newest message in view unless the reader scrolled up; then a button offers to jump back. the \"add a message\" button is story-only." } },
    haruspex: { flow: "F6", previewOnly: true, needs: ["peer.sendMessage"] },
  },
  args: { extra: 0, onJumpToLatest: fn() },
  render: args => {
    const [, updateArgs] = useArgs<ScrollArgs>();
    const groups = () => withExtra(args.extra);
    return (
      <div style={{ display: "grid", gap: "var(--hx-space-2)", "--hx-chat-scroll-height": "12rem" }}>
        <ChatScrollArea itemCount={groups()[0].messages.length} translate={translateScroll} onJumpToLatest={args.onJumpToLatest}>
          <ChatMessageList groups={groups()} translate={translateMessages} />
        </ChatScrollArea>
        <button type="button" onClick={() => updateArgs({ extra: args.extra + 1 })}>add a message</button>
      </div>
    );
  },
} satisfies Meta<ScrollArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AtLatest: Story = { name: "at latest" };

export const NewMessagesWhileScrolledUp: Story = {
  name: "new messages while scrolled up",
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const history = canvas.getByRole("region", { name: "conversation history" });
    history.scrollTop = 0;
    history.dispatchEvent(new Event("scroll"));
    await userEvent.click(canvas.getByRole("button", { name: "add a message" }));
    const jump = await canvas.findByRole("button", { name: "new messages" });
    await userEvent.click(jump);
    await expect(args.onJumpToLatest).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(canvas.queryByRole("button", { name: "new messages" })).not.toBeInTheDocument());
  },
};
