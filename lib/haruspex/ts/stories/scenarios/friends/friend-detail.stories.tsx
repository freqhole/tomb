import { storyTranslator } from "../../_support/pseudo";
import {
  FriendDetail, PanelPopover, PanelToolbar, SocialPanel, type FriendDetailProps, type PanelTab, type PersonView,
} from "@freqhole/haruspex/solid/ui";
import { cast, expectScenarioPasses, runScenario, settleScenario } from "@freqhole/haruspex/testing";
import { onCleanup, type JSX } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
// eslint-disable-next-line no-restricted-imports -- reuse the browser-safe multi-device scenario harness without expanding the package API.
import { buildDeviceWorld } from "../../../src/testing/peer/device-world.js";
import { panelFriends, people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { tagArgs, type FriendName } from "../../components/friends/fixtures";
import { panelTabs } from "../../components/panel-shell/fixtures";

const shellKeys = ["onSelectTab"] as const;
const detailKeys = [
  "onBack", "onAliasEdit", "onAliasDraftChange", "onAliasSave", "onAliasCancel", "onCopyId",
  "onAddTag", "onRemoveTag", "onCreateTag", "onRemove", "onRemoveConfirm", "onRemoveCancel",
] as const;
type Shell = { onSelectTab: (tab: PanelTab) => void };
type Handlers = Shell & Pick<FriendDetailProps, (typeof detailKeys)[number]>;
type HandlerKey = keyof Handlers;
const prefixes = ["nancy.fritzi", "nancy.irma", "sluggo.butch"] as const;
type Prefix = (typeof prefixes)[number];
type ScenarioArgs = { [K in `${Prefix}.${HandlerKey}`]: K extends `${Prefix}.${infer H extends HandlerKey}` ? Handlers[H] : never };

const handlerKeys = [...shellKeys, ...detailKeys];
const scenarioArgs = Object.fromEntries(prefixes.flatMap(p => handlerKeys.map(k => [`${p}.${k}`, fn()]))) as Record<keyof ScenarioArgs, ReturnType<typeof fn>>;
const handlers = (args: ScenarioArgs, p: Prefix) => Object.fromEntries(handlerKeys.map(k => [k, args[`${p}.${k}`]])) as Handlers;

function Panel(props: { me: PersonView; on: Handlers; children: JSX.Element }) {
  return (
    <>
      <PanelToolbar
        me={props.me} presence="online" requestCount={0}
      />
      <PanelPopover ariaLabel={`${props.me.name}'s panel`} tabs={panelTabs} selected="friends" onSelect={props.on.onSelectTab}>
        {props.children}
      </PanelPopover>
    </>
  );
}

function Detail(props: { args: ScenarioArgs; prefix: Prefix; friend: FriendName } & Partial<FriendDetailProps>) {
  const on = handlers(props.args, props.prefix);
  const friend = panelFriends[props.friend];
  return (
    <Panel me={people[props.prefix.split(".")[0] as "nancy" | "sluggo"]} on={on}>
      <FriendDetail
        {...on}
        person={people[props.friend]} presence={friend.presence} alias={props.alias ?? friend.alias}
        aliasEditing={props.aliasEditing} aliasDraft={props.aliasDraft}
        shortId={friend.shortId} fullId={friend.peerId} {...tagArgs(props.tags ?? friend.tags)}
        addedLabel={friend.addedLabel} addedAt={friend.addedAt} removeStep={props.removeStep ?? "idle"}
      />
    </Panel>
  );
}

const meta = {
  title: "Scenarios/Friends/Friend detail",
  parameters: { haruspex: { flow: "F4" } },
  args: scenarioArgs,
  render: args => (
    <Stage ariaLabel="friend detail examples">
      <Pane cast="nancy" name={`${people.nancy.name} · fritzi's details`}>
        <Detail args={args} prefix="nancy.fritzi" friend="fritzi" alias="aunt fritzi" tags={["neighbors", "record club"]} removeStep="idle" />
      </Pane>
      <Pane cast="nancy" name={`${people.nancy.name} · editing irma's alias`}>
        <Detail args={args} prefix="nancy.irma" friend="irma" aliasEditing aliasDraft="irma from record club" />
      </Pane>
      <Pane cast="sluggo" name={`${people.sluggo.name} · removing butch`}>
        <Detail args={args} prefix="sluggo.butch" friend="butch" removeStep="confirming" />
      </Pane>
    </Stage>
  ),
} satisfies Meta<ScenarioArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ViewEditRemove: Story = {
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const panels = within(canvasElement).getAllByRole("region", { name: /'s panel$/ });
    await userEvent.click(within(panels[0]).getByRole("button", { name: t("friends-detail-copy-id") }));
    await expect(args["nancy.fritzi.onCopyId"]).toHaveBeenCalledWith(panelFriends.fritzi.peerId);
    await userEvent.click(within(panels[0]).getByRole("button", { name: t("friends-remove-tag-label", { tag: "record club" }) }));
    await expect(args["nancy.fritzi.onRemoveTag"]).toHaveBeenCalledWith("record club");
    await expect(within(panels[1]).getByLabelText(t("friends-detail-alias"))).toHaveValue("irma from record club");
    await userEvent.click(within(panels[2]).getByRole("button", { name: t("friends-detail-remove-confirm") }));
    await expect(args["sluggo.butch.onRemoveConfirm"]).toHaveBeenCalledTimes(1);
  },
};

type DeviceWorld = Awaited<ReturnType<typeof buildDeviceWorld>>;

function SiblingPanels(props: { world: DeviceWorld }) {
  onCleanup(() => { void Promise.all(Object.values(props.world.peers).map(peer => peer.close())); });
  return <Stage ariaLabel="friend tags on two devices">
    <Pane cast="nancy" name="first device">
      <SocialPanel peer={props.world.peers.nancy} open chat="off" dismissOnClickOutside={false} />
    </Pane>
    <Pane cast="nancy" name="second device">
      <SocialPanel peer={props.world.peers["nancy.phone"]} open chat="off" dismissOnClickOutside={false} />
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
  play: async ({ canvasElement, globals, loaded }) => {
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
  },
};
