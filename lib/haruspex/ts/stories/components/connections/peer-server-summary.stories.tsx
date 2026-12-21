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
  args: { info: { name: info.name, description: info.description } },
  parameters: { docs: { description: { story: "the peer did not send a version, so no version label is shown." } }, haruspex: { flow: "F2", needs: [] } },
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
export const WithImage: Story = {
  name: "with image",
  args: { classes: { image: "record-artwork" } },
  render: (args) => (
    <HxPeerServerSummary
      {...args}
      image={
        <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <circle cx="12" cy="12" r="11" />
          <circle cx="12" cy="12" r="3" fill="none" stroke="var(--hx-surface)" />
        </svg>
      }
    />
  ),
  parameters: { docs: { description: { story: "the caller adds artwork and a class to the styled image slot." } }, haruspex: { flow: "F2", needs: [] } },
};
export const LongName: Story = {
  name: "long name",
  args: { info: { ...info, name: "nancy's records, tapes, zines and the occasional basement show archive" } },
  parameters: { docs: { description: { story: "a long name is cut off with an ellipsis on one line." } }, haruspex: { flow: "F2", needs: [] } },
};
