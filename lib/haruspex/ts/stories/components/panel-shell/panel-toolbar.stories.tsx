import { PanelToolbar, type PanelToolbarProps } from "@freqhole/haruspex/solid/ui";
import { Show } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { statesStory } from "../../_support/states";

const meta = {
  title: "Components/Panel shell/Toolbar",
  component: PanelToolbar,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the compact panel launcher: your avatar, connection state, an optional host slot and a pending-request count." } },
    haruspex: { flow: "panel" },
  },
  args: {
    me: people.nancy,
    presence: "online",
    requestCount: 0,
  },
} satisfies Meta<typeof PanelToolbar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  argTypes: { requestCount: { control: "select", options: [0, 3, 150] } },
  parameters: { docs: { description: { story: "the panel is closed and the online status is visible. pick a `requestCount`: waiting requests appear in the badge and the trigger's accessible name." } } },
};

const onNotes = fn();

const states = {
  closed: { caption: "the closed trigger reports that its panel is collapsed.", args: { open: false, ariaControls: "panel-example" } },
  open: { caption: "the open trigger reports the controlled panel through aria-expanded and aria-controls.", args: { open: true, ariaControls: "panel-example" } },
  "many requests": { caption: "counts above 99 are capped visually while the accessible name keeps the full count.", args: { requestCount: 150 } },
  "with extra slot": {
    caption: "the host fills the optional extra slot, here with a made-up notes button; nothing is drawn there by default.",
    // a getter, so every render gets its own button.
    args: { get extra() { return <button type="button" class="hx-button hx-button--secondary" onClick={() => onNotes()}>notes</button>; } },
  },
  offline: { caption: "the presence dot on your avatar turns muted while offline.", args: { presence: "offline", requestCount: 1 } },
  connecting: { caption: "while connecting, the comet ring turns in your accent with the warning-colored presence dot as its head.", args: { presence: "connecting" } },
  loading: { caption: "before any profile data settles: the empty neon avatar, and the comet ring in magenta.", args: { me: undefined, presence: "connecting" } },
} satisfies Record<string, { caption: string; args: Partial<PanelToolbarProps> }>;

export const States: Story = statesStory(states, (args: PanelToolbarProps) => (
  <>
    <PanelToolbar {...args} />
    <Show when={args.open}><section id="panel-example" aria-label="social panel">friends requests profile settings</section></Show>
  </>
));
