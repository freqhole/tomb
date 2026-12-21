import { PanelToolbar, type PanelToolbarItem } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { translatePanelToolbar } from "./fixtures";

const meta = {
  title: "Components/Panel shell/Toolbar",
  component: PanelToolbar,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the compact panel launcher: requests with a count, an optional host slot and your own avatar. pressing a button only reports it to the host." } },
    haruspex: { flow: "panel", previewOnly: true, needs: ["peer.requestInbox", "peer.presence"] },
  },
  args: {
    me: people.nancy,
    presence: "online",
    requestCount: 0,
    translate: translatePanelToolbar,
    onRequests: fn(),
    onProfile: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    const toggle = (item: PanelToolbarItem) => updateArgs({ active: args.active === item ? undefined : item });
    return (
      <PanelToolbar
        {...args}
        onRequests={() => { args.onRequests(); toggle("requests"); }}
        onProfile={() => { args.onProfile(); toggle("profile"); }}
      />
    );
  },
} satisfies Meta<typeof PanelToolbar>;

export default meta;
type Story = StoryObj<typeof meta>;

const onNotes = fn();

export const Idle: Story = {
  parameters: { docs: { description: { story: "no waiting requests, so the request badge is hidden." } } },
};
export const WithRequests: Story = {
  args: { requestCount: 3, active: "requests" },
  parameters: { docs: { description: { story: "three waiting requests show a badge; the requests button is pressed." } } },
};
export const ManyRequests: Story = {
  args: { requestCount: 150 },
  parameters: { docs: { description: { story: "counts above 99 are capped as 99+ in the badge; the accessible label keeps the full count." } } },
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
