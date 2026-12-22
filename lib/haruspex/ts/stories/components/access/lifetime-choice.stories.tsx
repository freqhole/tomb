import { LifetimeChoice } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";

const meta = {
  title: "Components/Access/Lifetime choice",
  component: LifetimeChoice,
  args: { value: { kind: "never" }, onChange: fn() },
  render: args => {
    const [draft, setDraft] = createSignal<typeof args.value>();
    return <div class="hx-flow"><LifetimeChoice value={draft() ?? args.value} onChange={value => { args.onChange(value); setDraft(value); }} /></div>;
  },
} satisfies Meta<typeof LifetimeChoice>;

export default meta;
type Story = StoryObj<typeof meta>;
export const NoExpiry: Story = {};
export const UntilDate: Story = { args: { value: { kind: "until", at: "2030-06-15" } } };
export const AfterInactivity: Story = { args: { value: { kind: "inactive", days: 90 } } };
export const PastDate: Story = { args: { value: { kind: "until", at: "2000-01-01" } } };
export const DaysOutOfRange: Story = { args: { value: { kind: "inactive", days: 3651 } } };
