import { ReachabilityChoice } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";

const meta = {
  title: "Components/Settings/Reachability choice",
  component: ReachabilityChoice,
  tags: ["autodocs"],
  parameters: { castFrame: "nancy" },
  args: { value: "friends", relayCount: 1, onChange: fn() },
  render: args => {
    const [value, setValue] = createSignal(args.value);
    return <ReachabilityChoice {...args} value={value()} onChange={next => {
      args.onChange(next);
      setValue(next);
    }} />;
  },
  play: async ({ canvasElement, args, globals }) => {
    const canvas = within(canvasElement);
    const t = storyTranslator(globals.locale);
    await expect(canvas.getByRole("radio", { name: t(`settings-reachability-${args.value}`) })).toHaveAttribute("aria-checked", "true");
    await expect(canvas.getByText(t(`settings-reachability-${args.value}-detail`))).toBeVisible();
    if (args.value === "nobody") {
      await expect(canvas.getByRole("note")).toHaveTextContent(t("settings-reachability-nobody-warning"));
      if (args.relayCount === 0) await expect(canvas.getByRole("note")).toHaveTextContent(t("settings-reachability-no-relays"));
      else await expect(canvas.queryByText(t("settings-reachability-no-relays"))).not.toBeInTheDocument();
    } else {
      await expect(canvas.queryByRole("note")).not.toBeInTheDocument();
    }
    const next = args.value === "open" ? "friends" : "open";
    await userEvent.click(canvas.getByRole("radio", { name: t(`settings-reachability-${next}`) }));
    await expect(args.onChange).toHaveBeenCalledWith(next);
    await expect(canvas.getByRole("radio", { name: t(`settings-reachability-${next}`) })).toHaveAttribute("aria-checked", "true");
  },
} satisfies Meta<typeof ReachabilityChoice>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Open: Story = { args: { value: "open" } };
export const Friends: Story = {};
export const NobodyWithRelays: Story = { args: { value: "nobody" } };
export const NobodyWithoutRelays: Story = { args: { value: "nobody", relayCount: 0 } };
