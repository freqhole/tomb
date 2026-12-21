import { defaultUiTranslator } from "@freqhole/haruspex/i18n";
import { HxPendingConnections, type HxPendingConnectionsProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";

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
  title: "Components/Connections/Pending connections",
  component: HxPendingConnections,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F2", needs: [] } },
  args: {
    pending: [testing, connected, failed, waiting, accepted, rejected],
    onSelect: fn(),
    onRetry: fn(),
    onRemove: fn(),
    translate: defaultUiTranslator,
  },
} satisfies Meta<typeof HxPendingConnections>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Populated: Story = {
  name: "populated",
  parameters: { docs: { description: { story: "one connection in every stage, as the add-peer runner reports them." } }, haruspex: { flow: "F2", needs: [] } },
};
export const Empty: Story = {
  name: "empty",
  args: { pending: [], emptyText: "no pending connections" },
  parameters: { docs: { description: { story: "the section shows the caller’s empty-state message instead of rows." } }, haruspex: { flow: "F2", needs: [] } },
};
export const HiddenWhenEmpty: Story = {
  name: "hidden when empty",
  args: { pending: [] },
  parameters: { docs: { description: { story: "without empty-state text, an empty list still renders nothing." } }, haruspex: { flow: "F2", needs: [] } },
};
export const Testing: Story = {
  name: "testing",
  args: { pending: [testing] },
  parameters: { docs: { description: { story: "the connection is being tested; retry is disabled and its icon spins." } }, haruspex: { flow: "F2", needs: [] } },
};
export const CustomIcons: Story = {
  name: "custom icons",
  args: {
    pending: [testing, failed],
    icons: {
      fallback: () => <span aria-hidden="true">?</span>,
      retry: (props) => <span aria-hidden="true" class={props.class} style={props.style}>↻</span>,
      remove: () => <span aria-hidden="true">×</span>,
    } satisfies NonNullable<HxPendingConnectionsProps["icons"]>,
  },
  parameters: { docs: { description: { story: "the caller replaces the image placeholder and action icons, keeping the testing animation and disabled retry." } }, haruspex: { flow: "F2", needs: [] } },
};
export const Ready: Story = {
  name: "ready",
  args: { pending: [connected] },
  parameters: { docs: { description: { story: "the peer answered; the action continues setup." } }, haruspex: { flow: "F2", needs: [] } },
};
export const Failed: Story = {
  name: "failed",
  args: { pending: [failed] },
  parameters: { docs: { description: { story: "the test failed; the row shows the error and falls back to a shortened address when the server name is unknown." } }, haruspex: { flow: "F2", needs: [] } },
};
export const Waiting: Story = {
  name: "waiting",
  args: { pending: [waiting] },
  parameters: { docs: { description: { story: "a knock was sent and is waiting for the admin; the action checks its status." } }, haruspex: { flow: "F9", needs: [] } },
};
export const Accepted: Story = {
  name: "accepted",
  args: { pending: [accepted] },
  parameters: { docs: { description: { story: "the admin granted access; selecting the row finishes setup." } }, haruspex: { flow: "F9", needs: [] } },
};
export const Rejected: Story = {
  name: "rejected",
  args: { pending: [rejected] },
  parameters: { docs: { description: { story: "the admin rejected the knock; the row can be removed." } }, haruspex: { flow: "F9", needs: [] } },
};
