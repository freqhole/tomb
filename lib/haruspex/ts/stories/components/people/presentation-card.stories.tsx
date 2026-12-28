import { HxPresentationCard, useT } from "@freqhole/haruspex/solid/ui";
import { For } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import { avatarImageUrl } from "../profile/fixtures";
import { nancyAvatar } from "../../_data/cast";
import { autoplay } from "../../_support/autoplay";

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
        <HxPresentationCard card={{ name: "light accent", accent: 0xcfb8ff }} />
        <HxPresentationCard card={{ name: "dark accent", accent: 0x123456 }} />
        <HxPresentationCard card={{ name: "picture", picture: avatarImageUrl, accent: 0xcfb8ff }} />
      </main>
    );
  },
} satisfies Meta;

export default meta;

export const AllKinds: StoryObj<typeof meta> = {
  parameters: { docs: { description: { story: "a person, a lychgate and a group, then three cards whose avatar is drawn from the accent alone or from a picture." } } },
  play: autoplay(async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    for (const card of cards) await expect(canvas.getByRole("heading", { name: card.name })).toBeVisible();
    const headers = canvasElement.querySelectorAll(".hx-person");
    await expect(headers).toHaveLength(6);
    await expect(headers[0].querySelector("img")).toHaveAttribute("src", nancyAvatar);
    await expect(headers[1].querySelector("img")).toBeNull();
    await expect(headers[1].querySelector(".hx-avatar")).toHaveAttribute("data-glyph", "C");
    await expect(headers[2].querySelector(".hx-person__bio")).toHaveTextContent(/…$/u);

    // a light accent gets dark text and a dark accent light text; a picture keeps the accent as its outline.
    const [light, dark, picture] = Array.from(headers).slice(3).map(header => header.querySelector<HTMLElement>(".hx-person__avatar")!);
    await expect(getComputedStyle(light).backgroundColor).toBe("rgb(207, 184, 255)");
    await expect(getComputedStyle(light).color).toBe("rgb(0, 0, 0)");
    await expect(getComputedStyle(dark).backgroundColor).toBe("rgb(18, 52, 86)");
    await expect(getComputedStyle(dark).color).toBe("rgb(255, 255, 255)");
    await expect(picture.querySelector("img")).toHaveAttribute("src", avatarImageUrl);
    await expect(getComputedStyle(picture).outlineColor).toBe("rgb(207, 184, 255)");
  }),
};
