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

const about = (story: string) => ({ docs: { description: { story } } });
const attachments = [
  { id: "tape", label: "blue tape, side a" },
  { id: "list", label: "saturday swap track list with the long title" },
];
const appPanel = (
  <div style={{ display: "grid", gap: "var(--hx-space-1)" }}>
    <strong>share a track</strong>
    <span style={{ color: "var(--hx-text-muted)" }}>app content goes here, above the bar.</span>
  </div>
);

export const Empty: Story = { name: "empty", parameters: about("nothing typed yet; send stays off.") };
export const Typing: Story = { name: "typing", args: { draft: "i'll bring the blue tape." }, parameters: about("a one-line draft; enter sends, shift-enter adds a line.") };
export const MultiLine: Story = {
  name: "multi-line",
  args: { draft: "list for saturday:\n- blue tape, side a\n- the reel with no label\n- extension cord\n- label maker\n- snacks for fritzi\n- the folding table" },
  parameters: about("the field grows with the text up to a cap, then scrolls."),
};
export const Sending: Story = {
  name: "sending",
  args: { draft: "i'll bring the blue tape.", state: "sending" },
  parameters: about("the draft is read only and send is off until the host is done."),
};
export const OfflineQueued: Story = {
  name: "offline queue",
  args: { draft: "i'll send the track list later.", state: "offline" },
  parameters: { ...about("offline: send turns into queue and a note says outgoing messages wait."), haruspex: { needs: ["peer.sendMessage", "peer.chatDelivery"] } },
};
export const Disabled: Story = { name: "disabled", args: { draft: "", disabled: true, placeholder: "messages are off for this friend" }, parameters: about("the host turned the composer off, for example for a blocked friend.") };
export const WithAttachments: Story = {
  name: "with attachments",
  args: { draft: "for saturday", attachments, onRemoveAttachment: fn() },
  parameters: about("attached items sit above the bar; long labels truncate. removing only logs an action."),
};
export const WithAppPanel: Story = {
  name: "with app panel",
  args: { draft: "", panel: appPanel },
  parameters: about("the panel slot holds app content above the bar."),
};
export const NarrowWidth: Story = {
  name: "narrow width",
  args: { draft: "for saturday, the long list", attachments, onRemoveAttachment: fn(), panel: appPanel },
  decorators: [Story => <div style={{ "inline-size": "320px", "max-inline-size": "100%" }}><Story /></div>],
  parameters: about("attachments and the panel in a 320px column."),
};
