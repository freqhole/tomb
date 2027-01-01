import { HxPeerServerSummary, type HxPeerServerSummaryProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { statesStory } from "../../_support/states";

const info: HxPeerServerSummaryProps["info"] = {
  name: "nancy's records",
  description: "a shelf of tapes and live sets",
  version: "0.4.0",
};

const meta = {
  title: "Components/Federation/Peer server summary",
  component: HxPeerServerSummary,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F2", needs: [] } },
  args: {
    info,
  },
} satisfies Meta<typeof HxPeerServerSummary>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: { docs: { description: { story: "the server answered hello with a name, description and version." } } },
};

const states = {
  "without version": { caption: "the peer did not send a version, so no version label is shown.", args: { info: { name: info.name, description: info.description } } },
  "without description": { caption: "the server shares no description, so only the name and version show.", args: { info: { ...info, description: null } } },
  "peer to peer": { caption: "reached over p2p; the version line is prefixed with a p2p marker.", args: { p2p: true } },
  "with image": {
    caption: "the caller adds artwork and a class to the styled image slot.",
    // a getter, so every render gets its own artwork.
    args: {
      classes: { image: "record-artwork" },
      get image() {
        return (
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="12" cy="12" r="11" />
            <circle cx="12" cy="12" r="3" fill="none" stroke="var(--hx-surface)" />
          </svg>
        );
      },
    },
  },
  "long name": {
    caption: "a long name is cut off with an ellipsis on one line.",
    args: { info: { ...info, name: "nancy's records, tapes, zines and the occasional basement show archive" } },
  },
} satisfies Record<string, { caption: string; args: Partial<HxPeerServerSummaryProps> }>;

export const States: Story = statesStory(states, (args: HxPeerServerSummaryProps) => <HxPeerServerSummary {...args} />);
