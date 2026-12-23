import { AccentSwatchRow, AvatarPicker, ProfileEditor, ProfileView, type AvatarPickerProps, type ProfileEditorProps } from "@freqhole/haruspex/solid/ui";
import { storyTranslator } from "../../_support/pseudo";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, within } from "storybook/test";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import {
  audiencePreviews, avatarImageUrl, profileDrafts, swatchOptions,
} from "../../components/profile/fixtures";

type ScenarioArgs = {
  "nancy.onFieldChange": ProfileEditorProps["onFieldChange"];
  "nancy.onSave": ProfileEditorProps["onSave"];
  "nancy.onCancel": NonNullable<ProfileEditorProps["onCancel"]>;
  "nancy.onAvatarPick": AvatarPickerProps["onPick"];
  "nancy.onAvatarSave": AvatarPickerProps["onSave"];
  "nancy.onAvatarClear": AvatarPickerProps["onClear"];
};

const meta = {
  title: "Scenarios/Profile/Profile sharing",
  parameters: { haruspex: { flow: "F5", previewOnly: true, needs: ["peer.setProfile", "peer.profileDisclosure", "peer.avatarBlob"] } },
  args: { "nancy.onFieldChange": fn(), "nancy.onSave": fn(), "nancy.onCancel": fn(), "nancy.onAvatarPick": fn(), "nancy.onAvatarSave": fn(), "nancy.onAvatarClear": fn() },
  render: args => (
    <Stage ariaLabel="editing and viewing nancy's profile">
      <Pane cast="nancy" name={`${people.nancy.name} · editing`}>
        <ProfileEditor
          draft={profileDrafts.filled}
          accentPicker={
            <AccentSwatchRow
              options={swatchOptions} selected={profileDrafts.filled.accent}
              onSelect={value => args["nancy.onFieldChange"]("accent", value)}
            />
          }
          avatarPicker={
            <AvatarPicker
              name={people.nancy.name} initials={people.nancy.initials} tone={people.nancy.tone}
              state="preview" value={avatarImageUrl} maxBytes={256 * 1024}
              onPick={args["nancy.onAvatarPick"]} onSave={args["nancy.onAvatarSave"]} onClear={args["nancy.onAvatarClear"]}
            />
          }
          onFieldChange={args["nancy.onFieldChange"]}
          onSave={args["nancy.onSave"]}
          onCancel={args["nancy.onCancel"]}
        />
      </Pane>
      <Pane cast="sluggo" name={`${people.sluggo.name} · friend`}>
        <ProfileView profile={audiencePreviews.friend} />
      </Pane>
      <Pane cast="fritzi" name={`${people.fritzi.name} · stranger`}>
        <ProfileView profile={audiencePreviews.stranger} />
      </Pane>
      <Pane cast="irma" name={`${people.irma.name} · requester`}>
        <ProfileView profile={audiencePreviews.requester} />
      </Pane>
    </Stage>
  ),
} satisfies Meta<ScenarioArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const EditAndView: Story = {
  play: async ({ canvasElement, args, globals, userEvent }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const views = canvas.getAllByRole("region", { name: t("profile-view-title") });
    await expect(within(views[0]).getByText(profileDrafts.filled.bio)).toBeVisible();
    await expect(within(views[1]).getByText(t("profile-view-empty"))).toBeVisible();
    await expect(within(views[2]).getByText(profileDrafts.filled.name)).toBeVisible();
    await userEvent.click(canvas.getByRole("button", { name: t("profile-cancel") }));
    await expect(args["nancy.onCancel"]).toHaveBeenCalledTimes(1);
    await userEvent.click(canvas.getByRole("button", { name: t("profile-save") }));
    await expect(args["nancy.onSave"]).toHaveBeenCalledTimes(1);
    await expect(canvas.queryByText(t("profile-saved"))).not.toBeInTheDocument();
  },
};
