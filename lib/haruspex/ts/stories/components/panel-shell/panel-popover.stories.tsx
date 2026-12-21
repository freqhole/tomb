import { FriendRow, PanelPopover, type PanelPopoverProps } from "@freqhole/haruspex/solid/ui";
import { For, type JSX } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { useArgs } from "storybook/preview-api";
import { fn } from "storybook/test";
import { friendRowArgs, translateFriendRow, type FriendName } from "../friends/fixtures";
import { panelTabs } from "./fixtures";

const friendNames: readonly FriendName[] = ["sluggo", "irma", "rollo", "fritzi", "butch"];

function InteractivePopover(props: { args: PanelPopoverProps; body?: () => JSX.Element; action?: () => JSX.Element }) {
  const [, updateArgs] = useArgs();
  return (
    <PanelPopover
      {...props.args}
      primaryAction={props.action?.()}
      onSelect={tab => {
        props.args.onSelect(tab);
        updateArgs({ selected: tab });
      }}
    >
      {props.body?.()}
    </PanelPopover>
  );
}

const meta = {
  title: "Components/Panel shell/Popover",
  component: PanelPopover,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "the panel container: a row of text tabs, a scrolling body supplied by the host and an optional action pinned below it." } },
    haruspex: { flow: "panel", previewOnly: true, needs: [] },
  },
  args: {
    ariaLabel: "friends panel",
    tabs: panelTabs,
    selected: "friends",
    onSelect: fn(),
  },
  render: args => <InteractivePopover args={args} />,
} satisfies Meta<typeof PanelPopover>;

export default meta;
type Story = StoryObj<typeof meta>;

export const FriendsTab: Story = {
  render: args => (
    <InteractivePopover
      args={args}
      body={() => (
        <For each={friendNames}>{name => <FriendRow {...friendRowArgs(name)} translate={translateFriendRow} onSelect={fn()} />}</For>
      )}
      action={() => <button type="button" class="hx-button hx-button--primary">add friend</button>}
    />
  ),
  parameters: { docs: { description: { story: "the friends tab with a few rows and a full-width add friend action pinned at the bottom." } } },
};
export const RequestsTab: Story = {
  args: { selected: "requests" },
  render: args => (
    <InteractivePopover
      args={args}
      body={() => <p style={{ margin: "var(--hx-space-4)", color: "var(--hx-text-muted)" }}>requests from sluggo and irma would be listed here.</p>}
    />
  ),
  parameters: { docs: { description: { story: "the requests tab selected; the body is whatever the host supplies." } } },
};
export const Empty: Story = {
  args: { tabs: panelTabs.map(tab => ({ id: tab.id, label: tab.label })) },
  parameters: { docs: { description: { story: "no body content and no pinned action, with tabs that carry no counts." } } },
};
