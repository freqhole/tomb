import { PanelToolbar } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";

const meta = {
  title: "Components/Panel shell/Toolbar",
  component: PanelToolbar,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the compact panel launcher: your avatar, connection state, an optional host slot and a pending-request count." } },
    haruspex: { flow: "panel", previewOnly: true, needs: ["peer.requestInbox", "peer.presence"] },
  },
  args: {
    me: people.nancy,
    presence: "online",
    requestCount: 0,
  },
} satisfies Meta<typeof PanelToolbar>;

export default meta;
type Story = StoryObj<typeof meta>;

const onNotes = fn();

export const Idle: Story = {
  parameters: { docs: { description: { story: "the panel is closed and the online status is visible." } } },
};
export const Closed: Story = {
  args: { open: false, ariaControls: "panel-example" },
  parameters: { docs: { description: { story: "the closed trigger reports that its panel is collapsed." } } },
};
export const Open: Story = {
  args: { open: true, ariaControls: "panel-example" },
  render: args => (
    <>
      <PanelToolbar {...args} />
      <section id="panel-example" aria-label="social panel">friends requests profile settings</section>
    </>
  ),
  parameters: { docs: { description: { story: "the open trigger reports the controlled panel through aria-expanded and aria-controls." } } },
};
export const WithRequests: Story = {
  args: { requestCount: 3 },
  parameters: { docs: { description: { story: "three waiting requests appear in the badge and trigger's accessible name." } } },
};
export const ManyRequests: Story = {
  args: { requestCount: 150 },
  parameters: { docs: { description: { story: "counts above 99 are capped visually while the accessible name keeps the full count." } } },
};
export const WithExtraSlot: Story = {
  render: args => (
    <PanelToolbar
      {...args}
      extra={<button type="button" class="hx-button hx-button--secondary" onClick={() => onNotes()}>notes</button>}
    />
  ),
  parameters: { docs: { description: { story: "the host fills the optional extra slot, here with a made-up notes button; nothing is drawn there by default." } } },
};
export const Offline: Story = {
  args: { presence: "offline", requestCount: 1 },
  parameters: { docs: { description: { story: "the presence dot on your avatar turns muted while offline." } } },
};
export const Connecting: Story = {
  args: { presence: "connecting" },
  parameters: { docs: { description: { story: "the presence dot uses the warning color while connecting." } } },
};
