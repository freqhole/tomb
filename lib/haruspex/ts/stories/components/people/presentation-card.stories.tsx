import { HxPresentationCard, useT } from "@freqhole/haruspex/solid/ui";
import { For } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import { avatarImageUrl } from "../profile/fixtures";

const cards = [
  {
    kind: "person",
    name: "nancy, collector of late-night independent radio sessions",
    bio: "collects recordings and annotates the gaps between tracks. ".repeat(3).trim(),
    picture: avatarImageUrl,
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
    await expect(headers[0].querySelector("img")).toHaveAttribute("src", avatarImageUrl);
    await expect(headers[1].querySelector("img")).toBeNull();
    await expect(headers[1].querySelector(".hx-avatar")).toHaveTextContent("C");
    await expect(headers[2].querySelector(".hx-person__bio")).toHaveTextContent(/…$/u);
  },
};
