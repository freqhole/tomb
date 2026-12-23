import { HxLychgateSelector, type HxLychgateSelectorProps } from "@freqhole/haruspex/solid/ui/accounts";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { action } from "storybook/actions";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { avatarImageUrl } from "../profile/fixtures";

type LychgateSelection = HxLychgateSelectorProps["selection"];
type LychgateTarget = ReturnType<LychgateSelection["targets"]>[number];

const homeLychgate: LychgateTarget = { type: "http", url: "https://hub.freqhole.net" };
const localLychgate: LychgateTarget = { type: "http", url: "http://localhost:8080" };
const peerLychgate: LychgateTarget = { type: "p2p", peerAddr: "7f3a9c1e5b2d4f6a8c0e1b3d5f7a9c2e4b6d8f0a1c3e5b7d9f2a4c6e8b0d1f3a" };

function lychgateSelection(targets: LychgateTarget[], selected: LychgateTarget | null, loading: boolean, error: string | null): LychgateSelection {
  return {
    targets: () => targets,
    selected: () => selected,
    error: () => error,
    loading: () => loading,
    load: fn(async () => {}),
    add: fn<LychgateSelection["add"]>(async input => {
      action("selection.add")(input);
    }),
    select: fn(action("selection.select")),
  };
}

const meta = {
  title: "Components/Accounts/Lychgate selector",
  component: HxLychgateSelector,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F12", needs: [] } },
  args: {
    selection: lychgateSelection([homeLychgate, localLychgate, peerLychgate], homeLychgate, false, null),
    presentation: target => target === homeLychgate
      ? { name: "community radio lychgate", bio: "accounts for the listening room.", picture: avatarImageUrl, accent: "violet" }
      : undefined,
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <main>
        <HxLychgateSelector
          {...args}
          selection={{
            ...args.selection,
            select: target => {
              args.selection.select(target);
              updateArgs({ selection: { ...args.selection, selected: () => target } });
            },
          }}
        />
      </main>
    );
  },
} satisfies Meta<typeof HxLychgateSelector>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {
  name: "empty",
  args: { selection: lychgateSelection([], null, false, null) },
  parameters: { docs: { description: { story: "no lychgates saved yet; add one by address or iroh node id." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Loading: Story = {
  name: "loading",
  args: { selection: lychgateSelection([], null, true, null) },
  parameters: { docs: { description: { story: "saved lychgates are loading; the address form is disabled." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Selected: Story = {
  name: "selected",
  parameters: { docs: { description: { story: "several saved lychgates with the first one selected." } }, haruspex: { flow: "F12", needs: [] } },
};
export const PeerSelected: Story = {
  name: "peer lychgate selected",
  args: { selection: lychgateSelection([homeLychgate, localLychgate, peerLychgate], peerLychgate, false, null) },
  parameters: { docs: { description: { story: "an iroh lychgate is selected; its node id wraps inside the button." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Unselected: Story = {
  name: "unselected",
  args: { selection: lychgateSelection([homeLychgate, localLychgate], null, false, null) },
  parameters: { docs: { description: { story: "saved lychgates exist but none is selected yet." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Adding: Story = {
  name: "adding",
  args: { selection: lychgateSelection([homeLychgate], homeLychgate, true, null) },
  parameters: { docs: { description: { story: "a new lychgate is being saved; the form is disabled until it finishes." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Failed: Story = {
  name: "error",
  args: { selection: lychgateSelection([homeLychgate], homeLychgate, false, "enter a valid iroh node ID") },
  parameters: { docs: { description: { story: "the entered address could not be parsed." } }, haruspex: { flow: "F12", needs: [] } },
};
