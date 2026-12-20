import { StatusBadge } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";

const meta = {
  title: "Components/People/Status badge",
  component: StatusBadge,
  tags: ["autodocs"],
  args: { text: "pending" },
  render: args => (
    <main>
      <h1>status badge</h1>
      <StatusBadge {...args} />
    </main>
  ),
  parameters: { haruspex: { flow: "F2", needs: ["peer.addFriend"] }, docs: { description: { story: "a compact request status." } } },
} satisfies Meta<typeof StatusBadge>;
export default meta;
export const Default: StoryObj<typeof meta> = {};
