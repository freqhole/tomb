import { ProfileView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { audiencePreviews } from "./fixtures";

type PreviewArgs = { audience: keyof typeof audiencePreviews };

const meta = {
  title: "Components/Profile/Profile view",
  tags: ["autodocs"],
  parameters: { castFrame: "nancy", haruspex: { flow: "F5", previewOnly: true, needs: ["peer.profileDisclosure"] } },
  args: { audience: "me" },
  argTypes: { audience: { control: "select", options: Object.keys(audiencePreviews) } },
  render: args => <main><ProfileView profile={audiencePreviews[args.audience]} /></main>,
} satisfies Meta<PreviewArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AsMe: Story = { parameters: { haruspex: { needs: [] } } };
export const AsFriend: Story = { args: { audience: "friend" } };
export const AsStranger: Story = { args: { audience: "stranger" } };
export const AsRequester: Story = { args: { audience: "requester" } };
