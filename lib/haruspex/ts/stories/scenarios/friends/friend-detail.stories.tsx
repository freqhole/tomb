import { storyTranslator } from "../../_support/pseudo";
import { SocialPanel } from "@freqhole/haruspex/solid/ui";
import { cast, expectScenarioPasses, runScenario, settleScenario } from "@freqhole/haruspex/testing";
import { onCleanup } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, waitFor, within } from "storybook/test";
// eslint-disable-next-line no-restricted-imports -- reuse the browser-safe multi-device scenario harness without expanding the package API.
import { buildDeviceWorld } from "../../../src/testing/peer/device-world.js";
import { Flyout, Pane, Stage } from "../../_stage/stage";
import { autoplay } from "../../_support/autoplay";

const meta = {
  title: "Scenarios/Friends/Friend detail",
  parameters: { haruspex: { flow: "F4" } },
} satisfies Meta;

export default meta;
type Story = StoryObj<typeof meta>;

type DeviceWorld = Awaited<ReturnType<typeof buildDeviceWorld>>;

function SiblingPanels(props: { world: DeviceWorld }) {
  onCleanup(() => { void Promise.all(Object.values(props.world.peers).map(peer => peer.close())); });
  return <Stage ariaLabel="friend tags on two devices">
    <Pane cast="nancy" name="first device">
      <SocialPanel peer={props.world.peers.nancy} open chat="off" dismissOnClickOutside={false} Flyout={Flyout} />
    </Pane>
    <Pane cast="nancy" name="second device">
      <SocialPanel peer={props.world.peers["nancy.phone"]} open chat="off" dismissOnClickOutside={false} Flyout={Flyout} />
    </Pane>
  </Stage>;
}

export const LiveSiblingTags: Story = {
  loaders: [async () => {
    const scenario = {
      name: "live sibling tags",
      cast: ["nancy", "nancy.phone", "fritzi", "sluggo"],
      steps: [
        { peer: "nancy", do: "addFriend", args: { to: "fritzi" } },
        { settle: true },
        { peer: "fritzi", do: "acceptRequest", args: { from: "nancy" } },
        { settle: true },
        { peer: "nancy", do: "addFriend", args: { to: "sluggo" } },
        { settle: true },
        { peer: "sluggo", do: "acceptRequest", args: { from: "nancy" } },
        { settle: true },
      ],
    } as const;
    const world = await buildDeviceWorld(scenario);
    try {
      expectScenarioPasses(await runScenario(scenario, world.env));
      await world.cores.nancy.refresh();
      await settleScenario(world.env);
      return { world };
    } catch (error) {
      await Promise.all(Object.values(world.peers).map(peer => peer.close()));
      throw error;
    }
  }],
  render: (_args, { loaded }) => <SiblingPanels world={loaded.world as DeviceWorld} />,
  play: autoplay(async ({ canvasElement, globals, loaded }) => {
    const t = storyTranslator(globals.locale);
    const world = loaded.world as DeviceWorld;
    const canvas = within(canvasElement);
    const panels = await canvas.findAllByRole("region", { name: t("panel-region", { name: "nancy" }) });
    const first = within(panels[0]);
    const second = within(panels[1]);
    const openFriend = async (panel: typeof first, name: string) => {
      const card = await panel.findByText(name, { selector: ".hx-people-row__name strong" });
      await userEvent.click(card.closest('[role="listitem"]')!.querySelector<HTMLElement>("[data-row-trigger]")!);
      await expect(panel.getByRole("button", { name: t("friends-detail-add-tag") })).toBeVisible();
    };
    const addTag = async (panel: typeof first, tag: string) => {
      const trigger = panel.getByRole("button", { name: t("friends-detail-add-tag") });
      await userEvent.click(trigger);
      const input = panel.getByRole("combobox", { name: t("friends-detail-add-tag") });
      await userEvent.type(input, tag);
      await userEvent.click(await within(canvasElement.ownerDocument.body).findByRole("option", { name: t("friends-detail-create-tag", { tag }) }));
      await expect(await panel.findByRole("button", { name: t("friends-remove-tag-label", { tag }) })).toBeVisible();
    };
    await openFriend(first, "fritzi");
    await openFriend(second, "fritzi");
    await userEvent.click(second.getByRole("button", { name: t("friends-detail-add-alias") }));
    await userEvent.type(second.getByRole("textbox", { name: t("friends-detail-alias") }), "aunt fritzi");
    await userEvent.click(second.getByRole("button", { name: t("friends-detail-save") }));
    await userEvent.click(await second.findByRole("button", { name: t("friends-detail-edit-alias") }));
    const alias = second.getByRole("textbox", { name: t("friends-detail-alias") });
    await expect(alias).toHaveValue("aunt fritzi");
    await userEvent.clear(alias);
    await userEvent.click(second.getByRole("button", { name: t("friends-detail-save") }));
    await expect(await second.findByRole("button", { name: t("friends-detail-add-alias") })).toBeVisible();
    const sibling = (await world.peers["nancy.phone"].snapshot()).devices.currentKey;
    world.env.network.setOnline(sibling, false);
    await addTag(first, "records");
    await addTag(second, "neighbors");
    world.env.network.setOnline(sibling, true);
    await world.cores.nancy.refresh();
    await settleScenario(world.env);
    for (const panel of [first, second]) {
      for (const tag of ["records", "neighbors"]) {
        await expect(await panel.findByRole("button", { name: t("friends-remove-tag-label", { tag }) })).toBeVisible();
      }
    }
    await userEvent.click(second.getByRole("button", { name: t("friends-remove-tag-label", { tag: "records" }) }));
    await waitFor(() => expect(second.queryByRole("button", { name: t("friends-remove-tag-label", { tag: "records" }) })).toBeNull());
    await settleScenario(world.env);
    await userEvent.click(second.getByRole("button", { name: t("friends-detail-remove") }));
    await userEvent.click(second.getByRole("button", { name: t("friends-detail-remove-confirm") }));
    await waitFor(async () => expect((await world.peers["nancy.phone"].snapshot()).friends.groups
      .flatMap(group => group.friends).map(friend => friend.person.id)).not.toContain(cast.fritzi.key));
    await openFriend(second, "sluggo");
    await userEvent.click(second.getByRole("button", { name: t("chat-friend-block") }));
    await waitFor(async () => expect((await world.peers["nancy.phone"].snapshot()).blocked.map(person => person.id)).toContain(cast.sluggo.key));
  }),
};
