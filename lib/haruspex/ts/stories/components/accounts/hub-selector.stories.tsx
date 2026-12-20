import { defaultUiTranslator } from "@freqhole/haruspex/i18n";
import { HxHubSelector, type HxHubSelectorProps } from "@freqhole/haruspex/solid/ui/accounts";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { action } from "storybook/actions";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";

type HubSelection = HxHubSelectorProps["selection"];
type HubTarget = ReturnType<HubSelection["targets"]>[number];

const homeHub: HubTarget = { type: "http", url: "https://hub.freqhole.net" };
const localHub: HubTarget = { type: "http", url: "http://localhost:8080" };
const peerHub: HubTarget = { type: "p2p", peerAddr: "7f3a9c1e5b2d4f6a8c0e1b3d5f7a9c2e4b6d8f0a1c3e5b7d9f2a4c6e8b0d1f3a" };

function hubSelection(targets: HubTarget[], selected: HubTarget | null, loading: boolean, error: string | null): HubSelection {
  return {
    targets: () => targets,
    selected: () => selected,
    error: () => error,
    loading: () => loading,
    load: fn(async () => {}),
    add: fn<HubSelection["add"]>(async input => {
      action("selection.add")(input);
    }),
    select: fn(action("selection.select")),
  };
}

const meta = {
  title: "Components/Accounts/Hub selector",
  component: HxHubSelector,
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F12", needs: [] } },
  args: {
    selection: hubSelection([homeHub, localHub, peerHub], homeHub, false, null),
    translate: defaultUiTranslator,
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <main>
        <HxHubSelector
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
} satisfies Meta<typeof HxHubSelector>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Empty: Story = {
  name: "empty",
  args: { selection: hubSelection([], null, false, null) },
  parameters: { docs: { description: { story: "no hubs saved yet; add one by address or iroh node id." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Loading: Story = {
  name: "loading",
  args: { selection: hubSelection([], null, true, null) },
  parameters: { docs: { description: { story: "saved hubs are loading; the address form is disabled." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Selected: Story = {
  name: "selected",
  parameters: { docs: { description: { story: "several saved hubs with the first one selected." } }, haruspex: { flow: "F12", needs: [] } },
};
export const PeerSelected: Story = {
  name: "peer hub selected",
  args: { selection: hubSelection([homeHub, localHub, peerHub], peerHub, false, null) },
  parameters: { docs: { description: { story: "an iroh hub is selected; its node id wraps inside the button." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Unselected: Story = {
  name: "unselected",
  args: { selection: hubSelection([homeHub, localHub], null, false, null) },
  parameters: { docs: { description: { story: "saved hubs exist but none is selected yet." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Adding: Story = {
  name: "adding",
  args: { selection: hubSelection([homeHub], homeHub, true, null) },
  parameters: { docs: { description: { story: "a new hub is being saved; the form is disabled until it finishes." } }, haruspex: { flow: "F12", needs: [] } },
};
export const Failed: Story = {
  name: "error",
  args: { selection: hubSelection([homeHub], homeHub, false, "enter a valid iroh node ID") },
  parameters: { docs: { description: { story: "the entered address could not be parsed." } }, haruspex: { flow: "F12", needs: [] } },
};
