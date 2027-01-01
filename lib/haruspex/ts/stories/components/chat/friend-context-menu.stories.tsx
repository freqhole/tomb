import { FriendContextMenu, type FriendContextMenuProps } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { people } from "../../_data/cast";
import { statesStory } from "../../_support/states";

const meta = {
  title: "Components/Chat/Friend menu",
  component: FriendContextMenu,
  tags: ["autodocs"],
  parameters: {
    docs: { description: { component: "opened by the host through `open`. arrow keys move, escape and tab close. each action only logs; nothing changes in the preview." } },
    haruspex: { flow: "F6" },
  },
  args: {
    open: true,
    friendId: people.sluggo.id,
    onDm: fn(),
    onAlias: fn(),
    onBlock: fn(),
    onRemove: fn(),
    onClose: fn(),
  },
} satisfies Meta<typeof FriendContextMenu>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const states = {
  open: { caption: "the menu with every action.", args: {} },
  blocked: { caption: "for a blocked friend, block turns into unblock.", args: { blocked: true } },
  "without block and remove": { caption: "the host can offer only some actions.", args: { actions: ["dm", "alias"] } },
  closed: { caption: "closed, the menu renders nothing.", args: { open: false } },
} satisfies Record<string, { caption: string; args: Partial<FriendContextMenuProps> }>;

export const States: Story = statesStory(states, (args: FriendContextMenuProps) => <FriendContextMenu {...args} />);
