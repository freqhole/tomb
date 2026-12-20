import { ProfileCard } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";

const meta = {
  title: "Components/People/Profile card",
  component: ProfileCard,
  tags: ["autodocs"],
  args: { person: { id: "fritzi", name: "fritzi", initials: "F", tone: "blue", description: "a friend of a friend" } },
  render: args => (
    <main>
      <h1>profile card</h1>
      <ProfileCard {...args} />
    </main>
  ),
  parameters: { haruspex: { flow: "F2", needs: ["peer.profileDisclosure"] }, docs: { description: { story: "a preview of what a person shares." } } },
} satisfies Meta<typeof ProfileCard>;
export default meta;
export const Default: StoryObj<typeof meta> = {};
