import { storyTranslator } from "../../_support/pseudo";
import {
  FriendDetail, PanelPopover, PanelToolbar, type FriendDetailProps, type PanelTab, type PersonView,
} from "@freqhole/haruspex/solid/ui";
import type { JSX } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { panelFriends, people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { tagArgs, type FriendName } from "../../components/friends/fixtures";
import { panelTabs } from "../../components/panel-shell/fixtures";

const shellKeys = ["onRequests", "onProfile", "onSelectTab"] as const;
const detailKeys = [
  "onBack", "onAliasEdit", "onAliasDraftChange", "onAliasSave", "onAliasCancel", "onCopyId",
  "onAddTag", "onRemoveTag", "onCreateTag", "onRemove", "onRemoveConfirm", "onRemoveCancel",
] as const;
type Shell = { onRequests: () => void; onProfile: () => void; onSelectTab: (tab: PanelTab) => void };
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
        onRequests={props.on.onRequests} onProfile={props.on.onProfile}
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
  parameters: { haruspex: { flow: "F4", needs: ["peer.friendManagement", "peer.friendTags", "peer.presence"] } },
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
