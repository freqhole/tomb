import { AvatarWithStatus, type AvatarPresence } from "@freqhole/haruspex/solid/ui";
import { For } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";

const presences: AvatarPresence[] = ["online", "nearby", "offline", "unknown", "connecting"];

const meta = {
  title: "Components/People/Avatar with status",
  component: AvatarWithStatus,
  tags: ["autodocs"],
  args: { presence: "online", children: undefined },
  parameters: {
    haruspex: { flow: "F4" },
    docs: { description: { component: "wraps any avatar with the presence dot the panel trigger uses, plus the presence as text for screen readers. without a presence the avatar renders alone." } },
  },
  render: () => (
    <ul style={{ display: "flex", gap: "var(--hx-section-md)", "list-style": "none", padding: 0 }}>
      <For each={presences}>{presence => (
        <li style={{ display: "grid", "justify-items": "center", gap: "var(--hx-gap-xs)" }}>
          <AvatarWithStatus presence={presence}>
            <span class="hx-avatar hx-avatar--teal" style={{ "inline-size": "2.5rem", "block-size": "2.5rem" }} aria-hidden="true">s</span>
          </AvatarWithStatus>
          <span aria-hidden="true">{presence}</span>
        </li>
      )}</For>
    </ul>
  ),
} satisfies Meta<typeof AvatarWithStatus>;

export default meta;

export const EveryPresence: StoryObj<typeof meta> = {
  name: "every presence",
  parameters: { docs: { description: { story: "online and nearby glow, offline is hollow, unknown hides the dot, connecting pulses." } } },
  play: autoplay(async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const texts = Array.from(canvasElement.querySelectorAll(".hx-avatar-status__text"), text => text.textContent);
    await expect(texts).toContain(t("people-presence-online"));
    await expect(texts).toContain(t("panel-status-connecting"));
    await expect(canvasElement.querySelectorAll(".hx-avatar-status__dot").length).toBe(presences.length);
  }),
};
