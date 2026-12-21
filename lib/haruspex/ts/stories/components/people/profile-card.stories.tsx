import { ProfileCard } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { people } from "../../_data/cast";

const meta = {
  title: "Components/People/Profile card",
  component: ProfileCard,
  tags: ["autodocs"],
  args: { person: people.fritzi },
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
