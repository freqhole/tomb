import {
  AccentSwatchRow, FriendRow, FriendTagSection, PanelPopover, PanelToolbar, ProfileView, RequestBox,
  type PanelTab, type RequestBoxProps, type RequestItemView,
} from "@freqhole/haruspex/solid/ui";
import { For, type JSX } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { panelFriends, people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { friendRowArgs, translateFriendRow, type FriendName } from "../../components/friends/fixtures";
import { panelTabs, translatePanelToolbar } from "../../components/panel-shell/fixtures";
import { swatchOptions, translateAccentSwatchRow, translateProfileView } from "../../components/profile/fixtures";
import { translateBox } from "../../components/requests/box-fixtures";

type PaneName = "nancy" | "sluggo" | "fritzi";
type ShellKey = "onRequests" | "onProfile";
type ShellArgs = { [K in `${PaneName}.${ShellKey}`]: () => void } & { [K in `${PaneName}.onSelectTab`]: (tab: PanelTab) => void };
type ScenarioArgs = ShellArgs & {
  "nancy.onAddFriend": () => void;
  "nancy.onSelectFriend": (personId: string) => void;
  "nancy.onToggleSection": (open: boolean) => void;
  "sluggo.onRequestAction": RequestBoxProps["onAction"];
  "sluggo.onSelectBox": RequestBoxProps["onSelect"];
  "sluggo.onToggleResolved": RequestBoxProps["onToggleResolved"];
  "sluggo.onClearAll": RequestBoxProps["onClearAll"];
  "fritzi.onAccentSelect": (value: string) => void;
};

function Panel(props: { args: ScenarioArgs; name: PaneName; requestCount: number; tab: PanelTab; primaryAction?: JSX.Element; children: JSX.Element }) {
  const on = (key: ShellKey) => () => props.args[`${props.name}.${key}`]();
  return (
    <>
      <PanelToolbar
        me={people[props.name]} presence="online" requestCount={props.requestCount} translate={translatePanelToolbar}
        active={props.tab === "requests" || props.tab === "profile" ? props.tab : undefined}
        onRequests={on("onRequests")} onProfile={on("onProfile")}
      />
      <PanelPopover
        ariaLabel={`${props.name}'s panel`} selected={props.tab} primaryAction={props.primaryAction}
        tabs={panelTabs.map(tab => (tab.id === "requests" ? { ...tab, count: props.requestCount } : tab))}
        onSelect={tab => props.args[`${props.name}.onSelectTab`](tab)}
      >
        {props.children}
      </PanelPopover>
    </>
  );
}

const friendNames = Object.keys(panelFriends) as FriendName[];
const groupBy = "hub nodes";
const sections = [
  { heading: groupBy, tone: "hub" as const, names: friendNames.filter(name => panelFriends[name].tags?.includes(groupBy)) },
  { heading: "other", tone: "default" as const, names: friendNames.filter(name => !panelFriends[name].tags?.includes(groupBy)) },
];

const tile = (person: RequestItemView["person"]) => ({ initials: person.initials, tone: person.tone });
const sluggoInbox: readonly RequestItemView[] = [
  { id: "in-nancy", direction: "incoming", title: "friend request", message: "saw you at the swap meet", tile: tile(people.nancy), person: people.nancy, ageLabel: "1h ago", at: "2026-12-20T19:30:00Z", status: "pending" },
  { id: "in-irma", direction: "incoming", title: "friend request", tile: tile(people.irma), person: people.irma, ageLabel: "2d ago", at: "2026-12-18T12:00:00Z", relayed: true, status: "pending" },
];

const meta = {
  title: "Scenarios/Panel/Social panel",
  parameters: {
    haruspex: { flow: "panel", previewOnly: true, needs: ["peer.friendDirectory", "peer.presence", "peer.friendTags", "peer.relayMarker", "peer.requestInbox", "peer.setProfile"] },
  },
  args: {
    "nancy.onRequests": fn(), "nancy.onProfile": fn(), "nancy.onSelectTab": fn(), "nancy.onAddFriend": fn(),
    "sluggo.onRequests": fn(), "sluggo.onProfile": fn(), "sluggo.onSelectTab": fn(),
    "fritzi.onRequests": fn(), "fritzi.onProfile": fn(), "fritzi.onSelectTab": fn(),
    "nancy.onSelectFriend": fn(), "nancy.onToggleSection": fn(),
    "sluggo.onRequestAction": fn(), "sluggo.onSelectBox": fn(), "sluggo.onToggleResolved": fn(), "sluggo.onClearAll": fn(),
    "fritzi.onAccentSelect": fn(),
  },
  render: args => {
    const row = (name: FriendName) => <FriendRow {...friendRowArgs(name)} translate={translateFriendRow} onSelect={args["nancy.onSelectFriend"]} />;
    return (
      <Stage ariaLabel="the social panel for three people">
        <Pane name={`${people.nancy.name} · friends`}>
          <Panel
            args={args} name="nancy" requestCount={2} tab="friends"
            primaryAction={<button type="button" class="hx-button hx-button--primary" style={{ width: "100%" }} onClick={() => args["nancy.onAddFriend"]()}>add friend</button>}
          >
            <For each={sections}>{section => (
              <FriendTagSection heading={section.heading} count={section.names.length} open tone={section.tone} onToggle={args["nancy.onToggleSection"]}>
                <For each={section.names}>{row}</For>
              </FriendTagSection>
            )}</For>
          </Panel>
        </Pane>
        <Pane name={`${people.sluggo.name} · requests`}>
          <Panel args={args} name="sluggo" requestCount={2} tab="requests">
            <RequestBox
              selected="inbox" inbox={sluggoInbox} outboxGroups={[]} inboxCount={sluggoInbox.length} showResolved={false} translate={translateBox}
              onSelect={args["sluggo.onSelectBox"]} onToggleResolved={args["sluggo.onToggleResolved"]} onClearAll={args["sluggo.onClearAll"]} onAction={args["sluggo.onRequestAction"]}
            />
          </Panel>
        </Pane>
        <Pane name={`${people.fritzi.name} · profile`}>
          <Panel args={args} name="fritzi" requestCount={0} tab="profile">
            <ProfileView
              profile={{ name: people.fritzi.name, bio: "keeps the neighborhood tape library.", accent: people.fritzi.tone }}
              avatar={<span class={`hx-avatar hx-avatar--${people.fritzi.tone}`} role="img" aria-label="fritzi's avatar">{people.fritzi.initials}</span>}
              translate={translateProfileView}
            />
            <AccentSwatchRow label="accent" options={swatchOptions} selected={people.fritzi.tone} translate={translateAccentSwatchRow} onSelect={args["fritzi.onAccentSelect"]} />
          </Panel>
        </Pane>
      </Stage>
    );
  },
} satisfies Meta<ScenarioArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ThreeTabs: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const nancy = within(canvas.getByRole("region", { name: "nancy's panel" }));
    await expect(nancy.getByText("hub nodes")).toBeVisible();
    await expect(nancy.getByText("relayed")).toBeVisible();
    await userEvent.click(nancy.getByRole("button", { name: `open details: ${people.sluggo.name}` }));
    await expect(args["nancy.onSelectFriend"]).toHaveBeenCalledWith(people.sluggo.id);
    const sluggo = within(canvas.getByRole("region", { name: "sluggo's panel" }));
    await userEvent.click(sluggo.getAllByRole("button", { name: "accept" })[0]);
    await expect(args["sluggo.onRequestAction"]).toHaveBeenCalledWith("accept", "in-nancy");
  },
};
