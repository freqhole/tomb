import { AccentSwatchRow, AvatarPicker, ChatConversationList, ProfileEditor, ProfileView, SocialPanel,
  type AvatarPickerProps, type ProfileEditorProps } from "@freqhole/haruspex/solid/ui";
import { cast, settleScenario } from "@freqhole/haruspex/testing";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, waitFor, within } from "storybook/test";
import { nancyAvatar, people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { onCleanup } from "solid-js";
import { closeSocialScenarioWorld, createSocialScenarioWorld, type SocialScenarioWorld } from "../friends/scenario-world";
import {
  audiencePreviews, profileDrafts, swatchOptions,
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
  parameters: { haruspex: { flow: "F5" } },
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
              state="preview" value={nancyAvatar} maxBytes={256 * 1024}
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
  play: autoplay(async ({ canvasElement, args, globals, userEvent }) => {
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
  }),
};

function StatusPair(props: { world: SocialScenarioWorld }) {
  onCleanup(() => { void closeSocialScenarioWorld(props.world); });
  const { nancy, sluggo } = props.world.peers;
  return <Stage ariaLabel="live status">
    <Pane cast="nancy"><SocialPanel peer={nancy} chat="off" dismissOnClickOutside={false} /></Pane>
    <Pane cast="sluggo"><SocialPanel peer={sluggo} chat="tab" dismissOnClickOutside={false}
      conversations={() => <ChatConversationList conversations={[{ id: cast.nancy.key, name: "nancy", kind: "direct" }]} onOpen={() => {}} />} />
    </Pane>
  </Stage>;
}

export const LiveStatus: Story = {
  parameters: { haruspex: { flow: "F5" } },
  loaders: [async () => ({ world: await createSocialScenarioWorld("friends") })],
  render: (_args, { loaded }) => <StatusPair world={loaded.world as SocialScenarioWorld} />,
  play: autoplay(async ({ canvasElement, globals, userEvent, loaded }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const body = within(canvasElement.ownerDocument.body);
    const world = loaded.world as SocialScenarioWorld;
    const { nancy, sluggo } = world.peers;
    const nancyTrigger = (await canvas.findAllByRole("button", { name: /nancy/ }))
      .find(element => element.dataset.tour === "panel-trigger")!;
    await userEvent.click(nancyTrigger);
    const region = await canvas.findByRole("region", { name: t("panel-region", { name: "nancy" }) });
    const own = within(region);
    await userEvent.click(own.getByRole("tab", { name: t("settings-title") }));
    await waitFor(() => expect(region.querySelector('[data-tour="settings-profile"]')).not.toBeNull());
    await userEvent.click(region.querySelector<HTMLElement>('[data-tour="settings-profile"]')!);
    const header = within(await own.findByRole("region", { name: t("profile-view-title") }));
    await userEvent.click(header.getByRole("button", { name: t("profile-status-edit") }));
    const text = own.getByRole("textbox", { name: t("profile-status-text") });
    await expect(text).toHaveFocus();
    await userEvent.type(text, "at the record store");
    await userEvent.type(own.getByRole("textbox", { name: t("profile-status-emoji") }), "\ud83c\udfb5");
    await userEvent.selectOptions(own.getByRole("combobox", { name: t("profile-status-expiry") }), "hour");
    const start = Date.now();
    await userEvent.click(own.getByRole("button", { name: t("profile-save") }));
    await waitFor(async () => expect((await nancy.profile.get()).status).toMatchObject({ text: "at the record store", emoji: "\ud83c\udfb5" }));
    await expect(await own.findByText("\ud83c\udfb5 at the record store")).toBeVisible();
    await expect((await nancy.profile.get()).status?.clearAt).toBeGreaterThanOrEqual(start + 3_600_000);
    await settleScenario(world.env);
    const friendOfSluggo = async () => (await sluggo.snapshot()).friends.groups
      .flatMap(group => group.friends).find(friend => friend.person.id === nancy.key);
    await expect((await friendOfSluggo())?.person.status).toMatchObject({ text: "at the record store", emoji: "\ud83c\udfb5" });
    const sluggoTrigger = canvas.getAllByRole("button", { name: /sluggo/ })
      .find(element => element.dataset.tour === "panel-trigger")!;
    await userEvent.click(sluggoTrigger);
    const friendPanel = () => within(canvas.getByRole("region", { name: t("panel-region", { name: "sluggo" }) }));
    const friend = friendPanel();
    await userEvent.click(friend.getByRole("tab", { name: t("chat-conversations") }));
    // the chats list keeps to the last message; the status shows in the person's hover card.
    const chats = within(friend.getByRole("tabpanel", { name: /^chats/ }));
    await expect(chats.queryByText("\ud83c\udfb5 at the record store")).not.toBeInTheDocument();
    const nancyRef = await chats.findByRole("button", { name: "nancy", expanded: false });
    await userEvent.hover(nancyRef);
    await expect(await body.findByRole("region", { name: "nancy" })).toHaveTextContent("at the record store");
    await userEvent.unhover(nancyRef);
    await userEvent.click(own.getByRole("button", { name: t("profile-status-edit") }));
    await userEvent.click(own.getByRole("button", { name: t("profile-status-clear") }));
    await expect(await own.findByRole("button", { name: t("profile-status-edit") })).toBeVisible();
    await settleScenario(world.env);
    await expect((await friendOfSluggo())?.person.status).toBeUndefined();
    await userEvent.click(sluggoTrigger);
    await expect(sluggoTrigger).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(sluggoTrigger);
    await expect(sluggoTrigger).toHaveAttribute("aria-expanded", "true");
    const cleared = await within(friendPanel().getByRole("tabpanel", { name: /^chats/ })).findByRole("button", { name: "nancy", expanded: false });
    await userEvent.hover(cleared);
    const card = await body.findByRole("region", { name: "nancy" });
    await expect(card).toHaveTextContent("always has a plan and a spare snack to share.");
    await expect(card).not.toHaveTextContent("at the record store");
    await userEvent.unhover(cleared);
  }),
};
