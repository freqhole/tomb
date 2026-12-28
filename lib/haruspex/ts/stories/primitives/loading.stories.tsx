import { AvatarWithStatus, Comet, Loading, type AvatarPresence, type CometProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor } from "storybook/test";
import { nancyAvatar } from "../_data/cast";
import { autoplay } from "../_support/autoplay";

type Args = CometProps & { presence: AvatarPresence };

const size = { "inline-size": "4rem", "block-size": "4rem" };

const meta = {
  title: "Components/primitives/Loading",
  component: Comet,
  tags: ["autodocs"],
  args: { active: true, color: "var(--hx-comet)", presence: "connecting", children: undefined },
  argTypes: {
    color: { control: { type: "select" }, options: ["var(--hx-comet)", "var(--hx-avatar-violet)", "var(--hx-avatar-teal)"] },
    presence: { control: "select", options: ["connecting", "online", "offline", "unknown"] },
  },
  parameters: {
    docs: { description: { component: "`Comet` draws a fading tail turning around any round child, right away and without data; a descendant marked `data-comet-head` (the presence dot) rides the ring as its head. `Loading` keeps the inline spinner and skeleton rows, shown after 150 ms." } },
  },
} satisfies Meta<Args>;

export default meta;

export const Comets: StoryObj<Args> = {
  parameters: { docs: { description: { story: "the empty neon avatar before any profile loads, and a picture avatar with its presence dot as the head. pick a `color` or turn `active` off." } } },
  render: args => (
    <div style={{ display: "flex", gap: "var(--hx-section-md)", "align-items": "center" }}>
      <Comet active={args.active} color={args.color}>
        <span class="hx-avatar" style={size} aria-hidden="true" />
      </Comet>
      <Comet active={args.active} color={args.color}>
        <AvatarWithStatus presence={args.presence}>
          <span class="hx-avatar" style={size} aria-hidden="true"><img src={nancyAvatar} alt="" /></span>
        </AvatarWithStatus>
      </Comet>
      <Loading />
      <div style={{ "inline-size": "12rem" }}><Loading variant="skeleton" rows={2} /></div>
    </div>
  ),
  play: autoplay(async ({ canvasElement }) => {
    const comets = canvasElement.querySelectorAll<HTMLElement>('[data-hxp="comet"][data-active]');
    await expect(comets).toHaveLength(2);
    // the head leaves its resting corner and rides the ring, half the comet's width out from the center.
    const head = canvasElement.querySelector<HTMLElement>("[data-comet-head]")!;
    await expect(comets[1].style.getPropertyValue("--hx-comet-r")).toBe(`${comets[1].offsetWidth / 2}px`);
    await expect(getComputedStyle(head).animationName).toBe("hx-comet");
    await waitFor(() => expect(canvasElement.querySelectorAll('[data-hxp="loading"]')).toHaveLength(2));
  }),
};
