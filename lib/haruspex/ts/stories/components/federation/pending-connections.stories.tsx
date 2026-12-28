import { HxPendingConnections, type HxPendingConnectionsProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { statesStory } from "../../_support/states";

type PendingRemote = HxPendingConnectionsProps["pending"][number];

const base: PendingRemote = {
  id: "pending-1",
  peer_addr: "efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef",
  transport: "wasm",
  stage: "testing",
  server_name: "nancy's records",
  server_description: "a shelf of tapes and live sets",
  server_version: "0.4.0",
  server_image_data: null,
  server_image_type: null,
  knock_username: null,
  knock_message: null,
  error_message: null,
};

const testing: PendingRemote = { ...base, id: "pending-testing", stage: "testing" };
const connected: PendingRemote = { ...base, id: "pending-connected", stage: "connected" };
const failed: PendingRemote = { ...base, id: "pending-failed", stage: "failed", server_name: null, error_message: "the peer did not answer within 10 seconds." };
const waiting: PendingRemote = { ...base, id: "pending-waiting", stage: "knock_pending", server_name: "sluggo's basement", knock_username: "fritzi", knock_message: "we met at the tape swap." };
const accepted: PendingRemote = { ...waiting, id: "pending-accepted", stage: "knock_accepted" };
const rejected: PendingRemote = { ...waiting, id: "pending-rejected", stage: "knock_rejected" };

const meta = {
  title: "Components/Federation/Pending connections",
  component: HxPendingConnections,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F2", needs: [] } },
  args: {
    pending: [testing, connected, failed, waiting, accepted, rejected],
    onSelect: fn(),
    onRetry: fn(),
    onRemove: fn(),
  },
} satisfies Meta<typeof HxPendingConnections>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: { docs: { description: { story: "one connection in every stage, as the add-peer runner reports them." } } },
};

const states = {
  empty: { caption: "the section shows the caller’s empty-state message instead of rows.", args: { pending: [], emptyText: "no pending connections" } },
  "hidden when empty": { caption: "without empty-state text, an empty list still renders nothing.", args: { pending: [] } },
  testing: { caption: "the connection is being tested; retry is disabled and its icon spins.", args: { pending: [testing] } },
  "custom icons": {
    caption: "the caller replaces the image placeholder and action icons, keeping the testing animation and disabled retry.",
    args: {
      pending: [testing, failed],
      icons: {
        fallback: () => <span aria-hidden="true">?</span>,
        retry: (props) => <span aria-hidden="true" class={props.class} style={props.style}>↻</span>,
        remove: () => <span aria-hidden="true">×</span>,
      },
    },
  },
  ready: { caption: "the peer answered; the action continues setup.", args: { pending: [connected] } },
  failed: {
    caption: "the test failed; the row shows the error and falls back to a shortened address when the server name is unknown.",
    args: { pending: [failed] },
  },
  waiting: { caption: "a knock was sent and is waiting for the admin; the action checks its status.", args: { pending: [waiting] } },
  accepted: { caption: "the admin granted access; selecting the row finishes setup.", args: { pending: [accepted] } },
  rejected: { caption: "the admin rejected the knock; the row can be removed.", args: { pending: [rejected] } },
} satisfies Record<string, { caption: string; args: Partial<HxPendingConnectionsProps> }>;

export const States: Story = statesStory(states, (args: HxPendingConnectionsProps) => <HxPendingConnections {...args} />);
