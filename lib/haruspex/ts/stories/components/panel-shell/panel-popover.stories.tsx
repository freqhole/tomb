import { FriendRow, PanelPopover, type PanelPopoverProps } from "@freqhole/haruspex/solid/ui";
import { For } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { friendRowArgs, type FriendName } from "../friends/fixtures";
import { statesStory } from "../../_support/states";
import { panelTabs } from "./fixtures";

const friendNames: readonly FriendName[] = ["sluggo", "irma", "rollo", "fritzi", "butch"];

const meta = {
  title: "Components/Panel shell/Popover",
  component: PanelPopover,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the panel container: a row of text tabs, a scrolling body supplied by the host and an optional action pinned below it." } },
    haruspex: { flow: "panel", needs: [] },
  },
  args: {
    ariaLabel: "friends panel",
    tabs: panelTabs,
    selected: "friends",
    onSelect: fn(),
  },
  render: args => {
    const [, updateArgs] = useArgs();
    return (
      <PanelPopover
        {...args}
        primaryAction={<button type="button" class="hx-button hx-button--primary">add friend</button>}
        onSelect={tab => {
          args.onSelect(tab);
          updateArgs({ selected: tab });
        }}
      >
        <For each={friendNames}>{name => <FriendRow {...friendRowArgs(name)} onSelect={fn()} />}</For>
      </PanelPopover>
    );
  },
} satisfies Meta<typeof PanelPopover>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {
  parameters: { docs: { description: { story: "the friends tab with a few rows and a full-width add friend action pinned at the bottom." } } },
};

const states = {
  "requests tab": {
    caption: "the requests tab selected; the body is whatever the host supplies.",
    // a getter, so every render gets its own body.
    args: {
      selected: "requests",
      get children() {
        return <p style={{ margin: "var(--hx-space-4)", color: "var(--hx-text-muted)" }}>requests from sluggo and irma would be listed here.</p>;
      },
    },
  },
  empty: { caption: "no body content and no pinned action, with tabs that carry no counts.", args: { tabs: panelTabs.map(tab => ({ id: tab.id, label: tab.label })) } },
} satisfies Record<string, { caption: string; args: Partial<PanelPopoverProps<string>> }>;

export const States: Story = statesStory(states, (args: PanelPopoverProps<string>) => <PanelPopover {...args} />);
