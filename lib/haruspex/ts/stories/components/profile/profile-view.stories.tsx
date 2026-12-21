import { ProfileView } from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { audiencePreviews, NancyAvatar, translateProfileView } from "./fixtures";

type PreviewArgs = { audience: keyof typeof audiencePreviews };

const meta = {
  title: "Components/Profile/Profile view",
  tags: ["autodocs"],
  parameters: { haruspex: { flow: "F5", previewOnly: true, needs: ["peer.profileDisclosure"] } },
  args: { audience: "me" },
  argTypes: { audience: { control: "select", options: Object.keys(audiencePreviews) } },
  render: args => {
    const preview = () => audiencePreviews[args.audience];
    return (
      <main>
        <ProfileView
          profile={preview().profile}
          avatar={preview().showAvatar ? <NancyAvatar /> : undefined}
          translate={translateProfileView}
        />
      </main>
    );
  },
} satisfies Meta<PreviewArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const AsMe: Story = { parameters: { haruspex: { needs: [] } } };
export const AsFriend: Story = { args: { audience: "friend" } };
export const AsStranger: Story = { args: { audience: "stranger" } };
export const AsRequester: Story = { args: { audience: "requester" } };
