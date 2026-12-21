import { ChatComposer } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { translateComposer } from "./fixtures";

const meta = {
  title: "Components/Chat/Composer",
  component: ChatComposer,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "edit the draft in the preview. submit only logs the action; it does not send, queue or clear the message." } },
    haruspex: { flow: "F6", previewOnly: true, needs: ["peer.sendMessage"] },
  },
  args: {
    draft: "",
    state: "ready",
    translate: translateComposer,
    onDraftChange: fn(),
    onSend: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <ChatComposer
        {...args}
        onDraftChange={draft => {
          args.onDraftChange?.(draft);
          updateArgs({ draft });
        }}
      />
    );
  },
} satisfies Meta<typeof ChatComposer>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = { name: "empty" };
export const Typing: Story = { name: "typing", args: { draft: "i'll bring the blue tape." } };
export const Sending: Story = { name: "sending", args: { draft: "i'll bring the blue tape.", state: "sending" } };
export const OfflineQueued: Story = {
  name: "offline queue",
  args: { draft: "i'll send the track list later.", state: "offline" },
};
