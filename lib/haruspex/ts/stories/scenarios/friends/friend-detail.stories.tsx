import {
  FriendDetail, PanelPopover, PanelToolbar, type FriendDetailProps, type PanelTab, type PersonView,
} from "@freqhole/haruspex/solid/ui";
import type { JSX } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { panelFriends, panelGroups, people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { translateFriendDetail, type FriendName } from "../../components/friends/fixtures";
import { panelTabs, translatePanelToolbar } from "../../components/panel-shell/fixtures";

const shellKeys = ["onAdd", "onRequests", "onTransfers", "onProfile", "onSelectTab"] as const;
const detailKeys = [
  "onBack", "onAliasEdit", "onAliasDraftChange", "onAliasSave", "onAliasCancel", "onCopyId",
  "onGroupSelect", "onGroupCreate", "onRemove", "onRemoveConfirm", "onRemoveCancel",
] as const;
type Shell = { onAdd: () => void; onRequests: () => void; onTransfers: () => void; onProfile: () => void; onSelectTab: (tab: PanelTab) => void };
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
        me={props.me} presence="online" requestCount={0} translate={translatePanelToolbar}
        onAdd={props.on.onAdd} onRequests={props.on.onRequests} onTransfers={props.on.onTransfers} onProfile={props.on.onProfile}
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
        shortId={friend.shortId} fullId={friend.peerId} groups={panelGroups} groupId={props.groupId ?? friend.group}
        addedLabel={friend.addedLabel} addedAt={friend.addedAt} removeStep={props.removeStep ?? "idle"}
        translate={translateFriendDetail}
      />
    </Panel>
  );
}

const meta = {
  title: "Scenarios/Friends/Friend detail",
  parameters: { haruspex: { flow: "F4", needs: ["peer.friendManagement", "peer.friendGroups", "peer.presence"] } },
  args: scenarioArgs,
  render: args => (
    <Stage ariaLabel="friend detail examples">
      <Pane name={`${people.nancy.name} · fritzi's details`}>
        <Detail args={args} prefix="nancy.fritzi" friend="fritzi" alias="aunt fritzi" groupId="neighbors" removeStep="idle" />
      </Pane>
      <Pane name={`${people.nancy.name} · editing irma's alias`}>
        <Detail args={args} prefix="nancy.irma" friend="irma" aliasEditing aliasDraft="irma from record club" />
      </Pane>
      <Pane name={`${people.sluggo.name} · removing butch`}>
        <Detail args={args} prefix="sluggo.butch" friend="butch" removeStep="confirming" />
      </Pane>
    </Stage>
  ),
} satisfies Meta<ScenarioArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ViewEditRemove: Story = {
  play: async ({ canvasElement, args }) => {
    const panels = within(canvasElement).getAllByRole("region", { name: /'s panel$/ });
    await userEvent.click(within(panels[0]).getByRole("button", { name: "copy" }));
    await expect(args["nancy.fritzi.onCopyId"]).toHaveBeenCalledWith(panelFriends.fritzi.peerId);
    await expect(within(panels[1]).getByLabelText("alias")).toHaveValue("irma from record club");
    await userEvent.click(within(panels[2]).getByRole("button", { name: "yes, remove" }));
    await expect(args["sluggo.butch.onRemoveConfirm"]).toHaveBeenCalledTimes(1);
  },
};
