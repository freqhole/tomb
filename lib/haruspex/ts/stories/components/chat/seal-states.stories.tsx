import { ChatComposer, type ChatComposerProps } from "@freqhole/haruspex/solid/ui";
import { For } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";

const states = [
  ["ready", "sealed", false],
  ["classical", "classical encryption only", false],
  ["waiting", "waiting for device", false],
  ["catching-up", "catching up", false],
  ["state-unreported", "status unreported", false],
  ["checking", "checking", true],
  ["unavailable", "unavailable", true],
  ["group-unavailable", "group sealing unavailable", true],
  ["not-friends", "not friends", true],
] as const satisfies readonly [NonNullable<ChatComposerProps["sealStatus"]>, string, boolean][];

const meta = {
  title: "Components/Chat/Seal States",
  parameters: {
    docs: { description: { story: "hover or focus the icon to read the seal status. when sealing is unavailable, the message input and send button are disabled." } },
  },
} satisfies Meta;

export default meta;

export const ComposerIndicators: StoryObj<typeof meta> = {
  name: "seal states",
  render: () => <For each={states}>{([status, label]) =>
    <section aria-label={label}>
      <strong>{label}</strong>
      <ChatComposer draft="" state="ready" sealStatus={status} />
    </section>
  }</For>,
  play: async ({ canvasElement, globals, userEvent }) => {
    const canvas = within(canvasElement);
    const page = within(canvasElement.ownerDocument.body);
    const t = storyTranslator(globals.locale);
    const ready = canvas.getByRole("button", { name: t("chat-seal-ready") });
    const accent = canvasElement.ownerDocument.createElement("span");
    accent.style.color = "var(--hx-accent)";
    ready.append(accent);
    await expect(getComputedStyle(ready).color).toBe(getComputedStyle(accent).color);
    await expect(getComputedStyle(canvas.getByRole("button", { name: t("chat-seal-classical") })).color)
      .toBe(getComputedStyle(accent).color);
    accent.remove();
    await expect(ready.querySelector("svg")?.getBoundingClientRect().width).toBe(14);
    await userEvent.tab();
    await expect(ready).toHaveFocus();
    await expect(await page.findByRole("tooltip")).toHaveTextContent(t("chat-seal-ready"));
    await userEvent.keyboard("{Escape}");
    for (const [status, label, blocked] of states) {
      const row = within(canvas.getByRole("region", { name: label }));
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
  },
};
