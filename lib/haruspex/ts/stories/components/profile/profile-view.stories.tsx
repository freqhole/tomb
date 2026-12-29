import { ProfileView } from "@freqhole/haruspex/solid/ui";
import { cast } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { statesStory } from "../../_support/states";
import { audiencePreviews } from "./fixtures";

type PreviewArgs = { audience: keyof typeof audiencePreviews };

const meta = {
  title: "Components/Profile/Profile view",
  tags: ["autodocs"],
  parameters: { castFrame: "nancy", haruspex: { flow: "F5" } },
  args: { audience: "me" },
  argTypes: { audience: { control: "select", options: Object.keys(audiencePreviews) } },
  render: args => <main><ProfileView profile={audiencePreviews[args.audience]} id={cast.nancy.key} /></main>,
} satisfies Meta<PreviewArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

const states = {
  friend: { caption: "what a friend sees.", args: { audience: "friend" } },
  stranger: { caption: "what a stranger sees.", args: { audience: "stranger" } },
  requester: { caption: "what someone who sent a request sees.", args: { audience: "requester" } },
} satisfies Record<string, { caption: string; args: Partial<PreviewArgs> }>;

export const States: Story = statesStory(states, (args: PreviewArgs) => <ProfileView profile={audiencePreviews[args.audience]} id={cast.nancy.key} />);
