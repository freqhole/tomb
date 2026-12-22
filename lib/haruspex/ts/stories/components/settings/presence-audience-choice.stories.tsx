import { PresenceAudienceChoice } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";

const meta = {
  title: "Components/Settings/Presence audience choice",
  component: PresenceAudienceChoice,
  tags: ["autodocs"],
  parameters: { castFrame: "nancy" },
  args: { value: "friends", onChange: fn() },
  render: args => {
    const [value, setValue] = createSignal(args.value);
    return <PresenceAudienceChoice {...args} value={value()} onChange={next => {
      args.onChange(next);
      setValue(next);
    }} />;
  },
  play: async ({ canvasElement, args, globals }) => {
    const canvas = within(canvasElement);
    const t = storyTranslator(globals.locale);
    await expect(canvas.getAllByRole("radio")).toHaveLength(3);
    await expect(canvas.getByRole("radio", { name: t(`settings-presence-${args.value}`) })).toHaveAttribute("aria-checked", "true");
    await expect(canvas.getByText(t(`settings-presence-${args.value}-detail`))).toBeVisible();
    const next = args.value === "friends" ? "nobody" : "friends";
    await userEvent.click(canvas.getByRole("radio", { name: t(`settings-presence-${next}`) }));
    await expect(args.onChange).toHaveBeenCalledWith(next);
    await expect(canvas.getByRole("radio", { name: t(`settings-presence-${next}`) })).toHaveAttribute("aria-checked", "true");
  },
} satisfies Meta<typeof PresenceAudienceChoice>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Friends: Story = {};
export const Everyone: Story = { args: { value: "everyone" } };
export const Nobody: Story = { args: { value: "nobody" } };
