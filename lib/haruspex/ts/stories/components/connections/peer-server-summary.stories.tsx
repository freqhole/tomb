import { defaultUiTranslator } from "@freqhole/haruspex/i18n";
import { HxPeerServerSummary, type HxPeerServerSummaryProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";

const info: HxPeerServerSummaryProps["info"] = {
  name: "nancy's records",
  description: "a shelf of tapes and live sets",
  version: "0.4.0",
};

const meta = {
  title: "Components/Connections/Peer server summary",
  component: HxPeerServerSummary,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F2", needs: [] } },
  args: {
    info,
    translate: defaultUiTranslator,
  },
} satisfies Meta<typeof HxPeerServerSummary>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WithVersion: Story = {
  name: "with version",
  parameters: { docs: { description: { story: "the server answered hello with a name, description and version." } }, haruspex: { flow: "F2", needs: [] } },
};
export const WithoutVersion: Story = {
  name: "without version",
  args: { info: { ...info, version: "" } },
  parameters: { docs: { description: { story: "the version is empty; the label still renders without a number." } }, haruspex: { flow: "F2", needs: [] } },
};
export const WithoutDescription: Story = {
  name: "without description",
  args: { info: { ...info, description: null } },
  parameters: { docs: { description: { story: "the server shares no description, so only the name and version show." } }, haruspex: { flow: "F2", needs: [] } },
};
export const PeerToPeer: Story = {
  name: "peer to peer",
  args: { p2p: true },
  parameters: { docs: { description: { story: "reached over p2p; the version line is prefixed with a p2p marker." } }, haruspex: { flow: "F2", needs: [] } },
};
export const LongName: Story = {
  name: "long name",
  args: { info: { ...info, name: "nancy's records, tapes, zines and the occasional basement show archive" } },
  parameters: { docs: { description: { story: "a long name is cut off with an ellipsis on one line." } }, haruspex: { flow: "F2", needs: [] } },
};
