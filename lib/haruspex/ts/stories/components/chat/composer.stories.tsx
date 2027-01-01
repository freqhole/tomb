import { ChatComposer, type ChatComposerProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { expect, fn, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { inState, statesStory } from "../../_support/states";

const meta = {
  title: "Components/Chat/Composer",
  component: ChatComposer,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "edit the draft in the preview. submit only logs the action; it does not send, queue or clear the message. hover or focus the seal icon to read the seal status; when sealing is unavailable, the message input and send button are disabled." } },
    haruspex: { flow: "F6", needs: ["peer.sendMessage", "peer.chatDelivery"] },
  },
  args: {
    draft: "",
    state: "ready",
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

export const Default: Story = {};

// seal status, its label and whether it turns the composer off.
const seals = [
  ["ready", "sealed", false],
  ["classical", "classical encryption only", false],
  ["waiting", "waiting for device", false],
  ["catching-up", "catching up", false],
  ["state-unreported", "status unreported", false],
  ["confirming", "waiting for them to confirm", false],
  ["checking", "checking", true],
  ["unavailable", "unavailable", true],
  ["group-unavailable", "group sealing unavailable", true],
  ["not-friends", "not friends", true],
] as const satisfies readonly [NonNullable<ChatComposerProps["sealStatus"]>, string, boolean][];

const states = {
  empty: { caption: "nothing typed yet; send stays off.", args: {} },
  typing: { caption: "a one-line draft; enter sends, shift-enter adds a line.", args: { draft: "i'll bring the blue tape." } },
  "multi-line": {
    caption: "the field grows with the text up to a cap, then scrolls.",
    args: { draft: "list for saturday:\n- blue tape, side a\n- the reel with no label\n- extension cord\n- label maker\n- snacks for fritzi\n- the folding table" },
  },
  sending: { caption: "the draft is read only and send is off until the host is done.", args: { draft: "i'll bring the blue tape.", state: "sending" } },
  "offline queue": { caption: "offline: send turns into queue and a note says outgoing messages wait.", args: { draft: "i'll send the track list later.", state: "offline" } },
  disabled: { caption: "the host turned the composer off, for example for a blocked friend.", args: { disabled: true, placeholder: "messages are off for this friend" } },
  "with attachments": {
    caption: "attached items sit above the bar; long labels truncate. removing only logs an action.",
    args: { draft: "for saturday", attachments, onRemoveAttachment: fn() },
  },
  "with app panel": { caption: "the panel slot holds app content above the bar.", args: { panel: appPanel } },
  ...Object.fromEntries(seals.map(([sealStatus, label]) => [`seal: ${label}`, { caption: `the seal icon says ${label}.`, args: { sealStatus } }])),
} satisfies Record<string, { caption: string; args: Partial<ChatComposerProps> }>;

export const States: Story = {
  ...statesStory(states, (args: ChatComposerProps) => <ChatComposer {...args} />),
  play: autoplay(async ({ canvasElement, globals, userEvent }) => {
    const page = within(canvasElement.ownerDocument.body);
    const t = storyTranslator(globals.locale);
    const sealed = inState(canvasElement, "seal: sealed");
    const ready = sealed.getByRole("button", { name: t("chat-seal-ready") });
    const accent = canvasElement.ownerDocument.createElement("span");
    accent.style.color = "var(--hx-accent)";
    ready.append(accent);
    await expect(getComputedStyle(ready).color).toBe(getComputedStyle(accent).color);
    await expect(getComputedStyle(inState(canvasElement, "seal: classical encryption only").getByRole("button", { name: t("chat-seal-classical") })).color)
      .toBe(getComputedStyle(accent).color);
    accent.remove();
    await expect(ready.querySelector("svg")?.getBoundingClientRect().width).toBe(14);
    sealed.getByRole("textbox", { name: t("chat-message") }).focus();
    await userEvent.tab({ shift: true });
    await expect(ready).toHaveFocus();
    await expect(await page.findByRole("tooltip")).toHaveTextContent(t("chat-seal-ready"));
    await userEvent.keyboard("{Escape}");
    for (const [status, label, blocked] of seals) {
      const row = inState(canvasElement, `seal: ${label}`);
      const text = status === "state-unreported" ? t("chat-seal-lock-unreported") : t(`chat-seal-${status}`);
      const indicator = row.getByRole("button", { name: text });
      const input = row.getByRole("textbox", { name: t("chat-message") });
      await expect(input).toHaveAccessibleDescription(text);
      if (blocked) await expect(input).toBeDisabled();
      else await expect(input).toBeEnabled();
      const iconBounds = indicator.getBoundingClientRect();
      const inputBounds = input.getBoundingClientRect();
      await expect(iconBounds.right).toBeLessThanOrEqual(inputBounds.left);
      await expect(iconBounds.top + iconBounds.height / 2).toBeLessThan(inputBounds.bottom);
      await expect(iconBounds.top + iconBounds.height / 2).toBeGreaterThan(inputBounds.top);
      await userEvent.hover(indicator);
      await expect(await page.findByRole("tooltip")).toHaveTextContent(text);
      await userEvent.unhover(indicator);
    }
  }),
};
