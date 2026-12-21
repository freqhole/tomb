import { ProfileEditor, ProfileView, type ProfileEditorProps } from "@freqhole/haruspex/solid/ui";
import { storyPeople } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import {
  accentOptions, audiencePreviews, NancyAvatar, profileDrafts, translateProfileEditor, translateProfileView,
} from "../../components/profile/fixtures";

type ScenarioArgs = {
  "nancy.onFieldChange": ProfileEditorProps["onFieldChange"];
  "nancy.onSave": ProfileEditorProps["onSave"];
};

const meta = {
  title: "Scenarios/Profile/Profile sharing",
  parameters: { haruspex: { flow: "F5", previewOnly: true, needs: ["peer.setProfile", "peer.profileDisclosure"] } },
  args: { "nancy.onFieldChange": fn(), "nancy.onSave": fn() },
  render: args => (
    <Stage ariaLabel="editing and viewing nancy's profile">
      <Pane name={`${storyPeople.nancy.name} · editing`}>
        <ProfileEditor
          draft={profileDrafts.filled}
          accentOptions={accentOptions}
          avatarPreview={<NancyAvatar />}
          translate={translateProfileEditor}
          onFieldChange={args["nancy.onFieldChange"]}
          onSave={args["nancy.onSave"]}
        />
      </Pane>
      <Pane name={`${storyPeople.sluggo.name} · friend`}>
        <ProfileView profile={audiencePreviews.friend.profile} avatar={<NancyAvatar />} translate={translateProfileView} />
      </Pane>
      <Pane name={`${storyPeople.fritzi.name} · stranger`}>
        <ProfileView profile={audiencePreviews.stranger.profile} translate={translateProfileView} />
      </Pane>
    </Stage>
  ),
} satisfies Meta<ScenarioArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const EditAndView: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const views = canvas.getAllByRole("region", { name: "profile" });
    await expect(within(views[0]).getByText(profileDrafts.filled.bio)).toBeVisible();
    await expect(within(views[1]).getByText("no profile details to show")).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: "save profile" }));
    await expect(args["nancy.onSave"]).toHaveBeenCalledTimes(1);
    await expect(canvas.queryByText("profile saved")).not.toBeInTheDocument();
  },
};
