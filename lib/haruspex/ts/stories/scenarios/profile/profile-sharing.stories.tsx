import { AccentSwatchRow, AvatarPicker, ProfileEditor, ProfileView, type AvatarPickerProps, type ProfileEditorProps } from "@freqhole/haruspex/solid/ui";
import { storyPeople } from "@freqhole/haruspex/testing";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { Pane, Stage } from "../../_stage/stage";
import {
  audiencePreviews, avatarImageUrl, NancyAvatar, profileDrafts, swatchOptions,
  translateAccentSwatchRow, translateAvatarPicker, translateProfileEditor, translateProfileView,
} from "../../components/profile/fixtures";

type ScenarioArgs = {
  "nancy.onFieldChange": ProfileEditorProps["onFieldChange"];
  "nancy.onSave": ProfileEditorProps["onSave"];
  "nancy.onAvatarPick": AvatarPickerProps["onPick"];
  "nancy.onAvatarSave": AvatarPickerProps["onSave"];
  "nancy.onAvatarClear": AvatarPickerProps["onClear"];
};

const meta = {
  title: "Scenarios/Profile/Profile sharing",
  parameters: { haruspex: { flow: "F5", previewOnly: true, needs: ["peer.setProfile", "peer.profileDisclosure", "peer.avatarBlob"] } },
  args: { "nancy.onFieldChange": fn(), "nancy.onSave": fn(), "nancy.onAvatarPick": fn(), "nancy.onAvatarSave": fn(), "nancy.onAvatarClear": fn() },
  render: args => (
    <Stage ariaLabel="editing and viewing nancy's profile">
      <Pane name={`${storyPeople.nancy.name} · editing`}>
        <ProfileEditor
          draft={profileDrafts.filled}
          accentPicker={
            <AccentSwatchRow
              label={translateProfileEditor("accent")} options={swatchOptions} selected={profileDrafts.filled.accent}
              translate={translateAccentSwatchRow} onSelect={value => args["nancy.onFieldChange"]("accent", value)}
            />
          }
          avatarPicker={
            <AvatarPicker
              name={storyPeople.nancy.name} initials={storyPeople.nancy.initials} tone={storyPeople.nancy.tone}
              state="preview" value={avatarImageUrl} maxBytes={256 * 1024} translate={translateAvatarPicker}
              onPick={args["nancy.onAvatarPick"]} onSave={args["nancy.onAvatarSave"]} onClear={args["nancy.onAvatarClear"]}
            />
          }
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
