import { SocialPanel, useT } from "@freqhole/haruspex/solid/ui";
import { buildWorld } from "@freqhole/haruspex/testing";
import { onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, waitFor, within } from "storybook/test";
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
  title: "Scenarios/Settings/Settings tab",
  parameters: { haruspex: { flow: "settings", needs: ["peer.settings"] } },
  loaders: [async ({ args }) => ({
    world: buildWorld(["nancy", "sluggo"], undefined, {
      nancy: {
        reachability: args.nobody ? "nobody" : "friends",
        limits: { notificationDisplay: 9 },
        ...(args.locked ? { locks: { presence: { value: "friends", reason: lockedReason } } } : {}),
      },
    }),
  })],
  render: (_args, { loaded }) => <SettingsStage world={loaded.world as World} />,
} satisfies Meta<{ nobody?: boolean; locked?: boolean }>;

export default meta;
type Story = StoryObj<typeof meta>;

async function panelFor({ canvasElement, globals }: Parameters<NonNullable<Story["play"]>>[0]) {
  const t = storyTranslator(globals.locale);
  const panel = await within(canvasElement).findByRole("region", { name: t("panel-region", { name: "nancy" }) });
  return { t, panel, view: within(panel) };
}

export const Home: Story = {};
export const NobodyOnThisDevice: Story = { args: { nobody: true } };

export const StablePanelSize: Story = {
  play: async context => {
    const { panel, view, t } = await panelFor(context);
    const initial = panel.getBoundingClientRect();
    await context.userEvent.click(view.getByRole("button", { name: /who can reach this device/ }));
    await expect(view.getByRole("heading", { name: t("settings-hub-reachability") })).toBeVisible();
    const focused = panel.getBoundingClientRect();
    await expect(Math.round(focused.width)).toBe(Math.round(initial.width));
    await expect(Math.round(focused.height)).toBe(Math.round(initial.height));
  },
};

export const NobodyShowsBanner: Story = {
  ...NobodyOnThisDevice,
  play: async context => {
    const { view } = await panelFor(context);
    await expect(view.getByRole("note")).toHaveTextContent("this device is not answering anyone");
    await expect(view.getByRole("button", { name: /friend requests/ })).toBeDisabled();
  },
};

export const LivePrivacy: Story = {
  args: { locked: true },
  play: async context => {
    const { view, t } = await panelFor(context);
    const { nancy, sluggo } = (context.loaded.world as World).peers;
    const { userEvent } = context;
    const cap = t("primitives-count-capped", { max: 9 });
    await expect(view.getByRole("tab", { name: /chats/ })).toHaveTextContent(cap);
    await expect(within(context.canvasElement).getByRole("button", { name: /online.*notifications/ })).toHaveTextContent(cap);
    await expect(view.getByRole("button", { name: /who can reach this device/ })).toHaveTextContent(t("settings-hub-this-device"));
    await userEvent.click(view.getByRole("button", { name: /who can see me online/ }));
    await expect(view.getByRole("note")).toHaveTextContent(lockedReason);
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
  },
};
