import { LifetimeChoice } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";

type LifetimeChoiceProps = Parameters<typeof LifetimeChoice>[0];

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
export const Default: Story = {};

const states = {
  "no expiry": { caption: "access never lapses.", args: {} },
  "until a date": { caption: "access ends on a chosen date.", args: { value: { kind: "until", at: "2030-06-15" } } },
  "after inactivity": { caption: "access ends after a number of days without use.", args: { value: { kind: "inactive", days: 90 } } },
  "past date": { caption: "a date in the past is flagged.", args: { value: { kind: "until", at: "2000-01-01" } } },
  "days out of range": { caption: "too many days of inactivity is flagged.", args: { value: { kind: "inactive", days: 3651 } } },
} satisfies Record<string, { caption: string; args: Partial<LifetimeChoiceProps> }>;

export const States: Story = statesStory(states, (args: LifetimeChoiceProps) => <div class="hx-flow"><LifetimeChoice {...args} /></div>);
