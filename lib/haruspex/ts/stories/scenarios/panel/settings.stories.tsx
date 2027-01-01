import { SocialPanel, useT } from "@freqhole/haruspex/solid/ui";
import { buildWorld } from "@freqhole/haruspex/testing";
import { onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
import { autoplay } from "../../_support/autoplay";
import { storyTranslator } from "../../_support/pseudo";
import { Pane, Stage } from "../../_stage/stage";

type World = ReturnType<typeof buildWorld>;
const lockedReason = "the library requires friends-only presence";

function SettingsStage(props: { world: World }) {
  const t = useT();
  onCleanup(() => { void Promise.all(Object.values(props.world.peers).map(peer => peer.close())); });
  return <Stage ariaLabel={t("settings-title")}>
    <Pane cast="nancy" name={t("settings-scenario-pane", { name: "nancy" })}>
      <SocialPanel peer={props.world.peers.nancy} open route={{ tab: "settings" }} chat="tab" unreadMessages={12} />
    </Pane>
  </Stage>;
}

const meta = {
  title: "Scenarios/Panel/Settings tab",
  parameters: { haruspex: { flow: "settings", needs: ["peer.settings"] } },
  loaders: [async () => ({
    world: buildWorld(["nancy", "sluggo"], undefined, {
      nancy: {
        reachability: "friends",
        limits: { notificationDisplay: 9 },
        locks: { presence: { value: "friends", reason: lockedReason } },
      },
    }),
  })],
  render: (_args, { loaded }) => <SettingsStage world={loaded.world as World} />,
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

async function panelFor({ canvasElement, globals }: Parameters<NonNullable<Story["play"]>>[0]) {
  const t = storyTranslator(globals.locale);
  const panel = await within(canvasElement).findByRole("region", { name: t("panel-region", { name: "nancy" }) });
  return { t, panel, view: within(panel) };
}

export const LivePrivacy: Story = {
  play: autoplay(async context => {
    const { panel, view, t } = await panelFor(context);
    const { nancy, sluggo } = (context.loaded.world as World).peers;
    const { userEvent } = context;
    const cap = t("primitives-count-capped", { max: 9 });
    await expect(view.getByRole("tab", { name: /chats/ })).toHaveTextContent(cap);
    await expect(within(context.canvasElement).getByRole("button", { name: /online.*notifications/ })).toHaveTextContent(cap);
    await expect(view.getByRole("button", { name: /who can reach this device/ })).toHaveTextContent(t("settings-hub-this-device"));
    const initial = panel.getBoundingClientRect();
    await userEvent.click(view.getByRole("button", { name: /who can see me online/ }));
    await expect(view.getByRole("note")).toHaveTextContent(lockedReason);
    // a settings screen keeps the panel's size.
    await expect(Math.round(panel.getBoundingClientRect().width)).toBe(Math.round(initial.width));
    await expect(Math.round(panel.getBoundingClientRect().height)).toBe(Math.round(initial.height));
    await expect(view.getByRole("radio", { name: /^nobody/ })).toBeDisabled();
    await userEvent.click(view.getByRole("button", { name: t("settings-hub-back") }));
    await userEvent.click(view.getByRole("button", { name: /friend requests/ }));
    await userEvent.click(view.getByRole("radio", { name: /^not allowed/ }));
    await waitFor(async () => expect(await nancy.settings.get()).toMatchObject({ requests: "not_allowed" }));
    await expect(await sluggo.settings.get()).toMatchObject({ requests: "allowed" });
    await userEvent.click(view.getByRole("button", { name: t("settings-hub-back") }));
    await userEvent.click(view.getByRole("button", { name: /who can reach this device/ }));
    await userEvent.click(view.getByRole("radio", { name: /^everyone/ }));
    await waitFor(async () => expect(await nancy.settings.get()).toMatchObject({ reachability: "open" }));
    await userEvent.click(view.getByRole("radio", { name: /^nobody/ }));
    await waitFor(async () => expect(await nancy.settings.get()).toMatchObject({ reachability: "nobody" }));
    await userEvent.click(view.getByRole("button", { name: t("settings-hub-back") }));
    await expect(view.getByRole("note")).toHaveTextContent("this device is not answering anyone");
    await expect(view.getByRole("button", { name: /friend requests/ })).toBeDisabled();
  }),
};
