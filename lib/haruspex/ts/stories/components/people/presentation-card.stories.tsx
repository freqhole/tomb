import { HxPresentationCard, useT } from "@freqhole/haruspex/solid/ui";
import { For } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import { avatarImageUrl } from "../profile/fixtures";
import { nancyAvatar } from "../../_data/cast";

const cards = [
  {
    kind: "person",
    name: "nancy, collector of late-night independent radio sessions",
    bio: "collects recordings and annotates the gaps between tracks. ".repeat(3).trim(),
    picture: nancyAvatar,
    accent: "violet",
  },
  {
    kind: "lychgate",
    name: "community radio lychgate",
    bio: "a place to sign in and share access to the listening room.",
    accent: 0x479fbc,
  },
  {
    kind: "group",
    name: "the listening club",
    bio: "exchanging listening notes and comparing session recordings. ".repeat(12),
    picture: avatarImageUrl,
    accent: "teal",
  },
] as const;

const meta = {
  title: "Components/People/Presentation card",
  render: () => {
    const t = useT();
    return (
      <main class="hx-flow">
        <For each={cards}>{card => <HxPresentationCard card={card} kindLabel={t(`presentation-card-${card.kind}`)} heading />}</For>
      </main>
    );
  },
} satisfies Meta;

export default meta;

export const AllKinds: StoryObj<typeof meta> = {
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const card of cards) await expect(canvas.getByRole("heading", { name: card.name })).toBeVisible();
    const headers = canvasElement.querySelectorAll(".hx-person");
    await expect(headers).toHaveLength(3);
    await expect(headers[0].querySelector("img")).toHaveAttribute("src", nancyAvatar);
    await expect(headers[1].querySelector("img")).toBeNull();
    await expect(headers[1].querySelector(".hx-avatar")).toHaveAttribute("data-glyph", "C");
    await expect(headers[2].querySelector(".hx-person__bio")).toHaveTextContent(/…$/u);
  },
};

export const AccentAvatars: StoryObj<typeof meta> = {
  render: () => (
    <main class="hx-flow">
      <HxPresentationCard card={{ name: "light accent", accent: 0xcfb8ff }} />
      <HxPresentationCard card={{ name: "dark accent", accent: 0x123456 }} />
      <HxPresentationCard card={{ name: "picture", picture: avatarImageUrl, accent: 0xcfb8ff }} />
    </main>
  ),
  play: async ({ canvasElement }) => {
    const avatars = canvasElement.querySelectorAll<HTMLElement>(".hx-person__avatar");
    await expect(avatars).toHaveLength(3);
    await expect(getComputedStyle(avatars[0]).backgroundColor).toBe("rgb(207, 184, 255)");
    await expect(getComputedStyle(avatars[0]).color).toBe("rgb(0, 0, 0)");
    await expect(getComputedStyle(avatars[1]).backgroundColor).toBe("rgb(18, 52, 86)");
    await expect(getComputedStyle(avatars[1]).color).toBe("rgb(255, 255, 255)");
    await expect(avatars[2].querySelector("img")).toHaveAttribute("src", avatarImageUrl);
    await expect(getComputedStyle(avatars[2]).outlineColor).toBe("rgb(207, 184, 255)");
  },
};
