import { MemberAvatarStack, type MemberAvatarItem } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { fn } from "storybook/test";
import { castNames, people } from "../../_data/cast";

const members: MemberAvatarItem[] = castNames.map(name => ({ id: people[name].id, name: people[name].name, accent: people[name].tone }));

const meta = {
  title: "Components/People/Member avatar stack",
  component: MemberAvatarStack,
  tags: ["autodocs"],
  args: { members, max: 3 },
  parameters: { docs: { description: { component: "overlapping initials with a +n count for the rest." } } },
} satisfies Meta<typeof MemberAvatarStack>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Overflow: Story = { name: "overflow" };
export const Clickable: Story = { name: "clickable", args: { size: "lg", title: "8 members", onClick: fn() } };
