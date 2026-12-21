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
    docs: { description: { component: "the compact panel launcher: add, requests with a count, transfers and your own avatar. pressing a button only reports it to the host." } },
    haruspex: { flow: "panel", previewOnly: true, needs: ["peer.requestInbox", "peer.transfers", "peer.presence"] },
  },
  args: {
    me: people.nancy,
    presence: "online",
    requestCount: 0,
    translate: translatePanelToolbar,
    onAdd: fn(),
    onRequests: fn(),
    onTransfers: fn(),
    onProfile: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    const toggle = (item: PanelToolbarItem) => updateArgs({ active: args.active === item ? undefined : item });
    return (
      <PanelToolbar
        {...args}
        onAdd={() => { args.onAdd(); toggle("add"); }}
        onRequests={() => { args.onRequests(); toggle("requests"); }}
        onTransfers={() => { args.onTransfers(); toggle("transfers"); }}
        onProfile={() => { args.onProfile(); toggle("profile"); }}
      />
    );
  },
} satisfies Meta<typeof PanelToolbar>;

export default meta;
type Story = StoryObj<typeof meta>;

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
export const TransfersActive: Story = {
  args: { transfersActive: true },
  parameters: { docs: { description: { story: "a transfer is running, so the transfers button gets an accent ring." } } },
};
export const Offline: Story = {
  args: { presence: "offline", requestCount: 1 },
  parameters: { docs: { description: { story: "the presence dot on your avatar turns muted while offline." } } },
};
