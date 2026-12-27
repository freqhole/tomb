import { StorageUsageBar, useT } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, within } from "storybook/test";
import { storyTranslator } from "../../_support/pseudo";

const gib = 1024 ** 3;
const meta = {
  title: "Components/Shared/Storage usage",
  component: StorageUsageBar,
  tags: ["autodocs"],
  args: { used: 1.5 * gib, allowed: 4 * gib },
  render: args => <div style={{ width: "360px", "max-width": "100%" }}><StorageUsageBar {...args} /></div>,
} satisfies Meta<typeof StorageUsageBar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const PartiallyUsed: Story = {
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const label = t("storage-usage", { used: t("storage-size-gib", { value: 1.5 }), allowed: t("storage-size-gib", { value: 4 }) });
    const bar = canvas.getByRole("progressbar", { name: label });
    await expect(bar).toHaveAttribute("value", String(1.5 * gib));
    await expect(bar).toHaveAttribute("max", String(4 * gib));
  },
};

export const Empty: Story = {
  args: { used: 0 },
  play: async ({ canvasElement }) => {
    await expect(within(canvasElement).getByRole("progressbar")).toHaveAttribute("value", "0");
  },
};

export const OverLimit: Story = {
  args: { used: 5 * gib },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const label = t("storage-usage", { used: t("storage-size-gib", { value: 5 }), allowed: t("storage-size-gib", { value: 4 }) });
    await expect(within(canvasElement).getByRole("progressbar", { name: label })).toHaveAttribute("value", String(4 * gib));
  },
};

export const NoClassLimit: Story = {
  args: { allowed: undefined },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    await expect(canvas.getByText(t("storage-usage-unlimited", { used: t("storage-size-gib", { value: 1.5 }) }))).toBeVisible();
    await expect(canvas.queryByRole("progressbar")).toBeNull();
  },
};

export const CustomLabel: Story = {
  render: args => {
    const t = useT();
    return <StorageUsageBar {...args} label={t("storage-breakdown")} />;
  },
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    await expect(within(canvasElement).getByRole("progressbar", { name: t("storage-breakdown") })).toBeVisible();
  },
};
