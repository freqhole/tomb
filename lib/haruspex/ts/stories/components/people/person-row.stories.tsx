import { PersonRow } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { people } from "../../_data/cast";

const meta = {
  title: "Components/People/Person row",
  component: PersonRow,
  tags: ["autodocs"],
  args: { person: { ...people.nancy, description: "you" } },
  render: args => (
    <main>
      <h1>person row</h1>
      <PersonRow {...args} />
    </main>
  ),
  parameters: { castFrame: "person", haruspex: { flow: "F2", needs: ["peer.profileDisclosure"] }, docs: { description: { story: "a person's disclosed identity." } } },
} satisfies Meta<typeof PersonRow>;
export default meta;
export const Default: StoryObj<typeof meta> = {};
export const Butch: StoryObj<typeof meta> = { args: { person: people.butch } };
