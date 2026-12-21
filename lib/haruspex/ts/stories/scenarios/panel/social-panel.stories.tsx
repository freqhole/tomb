import {
  AccentSwatchRow, FriendGroupSection, FriendRow, PanelPopover, PanelToolbar, ProfileView, RequestBox,
  type AccentSwatchOption, type AccentSwatchRowTranslate, type PanelTab, type RequestBoxProps, type RequestItemView,
} from "@freqhole/haruspex/solid/ui";
import { For, type JSX } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { panelFriends, panelGroups, people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { friendRowArgs, translateFriendRow, type FriendName } from "../../components/friends/fixtures";
import { panelTabs, translatePanelToolbar } from "../../components/panel-shell/fixtures";
import { translateProfileView } from "../../components/profile/fixtures";
import { translateBox } from "../../components/requests/box-fixtures";

type PaneName = "nancy" | "sluggo" | "fritzi";
type ShellKey = "onAdd" | "onRequests" | "onTransfers" | "onProfile";
type ShellArgs = { [K in `${PaneName}.${ShellKey}`]: () => void } & { [K in `${PaneName}.onSelectTab`]: (tab: PanelTab) => void };
type ScenarioArgs = ShellArgs & {
  "nancy.onSelectFriend": (personId: string) => void;
  "nancy.onToggleGroup": (open: boolean) => void;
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
        onAdd={on("onAdd")} onRequests={on("onRequests")} onTransfers={on("onTransfers")} onProfile={on("onProfile")}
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
const ungrouped = friendNames.filter(name => !panelFriends[name].group);
const grouped = panelGroups.map(group => ({ ...group, names: friendNames.filter(name => panelFriends[name].group === group.id) }));

const tile = (person: RequestItemView["person"]) => ({ initials: person.initials, tone: person.tone });
const sluggoInbox: readonly RequestItemView[] = [
  { id: "in-nancy", direction: "incoming", title: "friend request", message: "saw you at the swap meet", tile: tile(people.nancy), person: people.nancy, ageLabel: "1h ago", at: "2026-12-20T19:30:00Z", status: "pending" },
  { id: "in-irma", direction: "incoming", title: "friend request", tile: tile(people.irma), person: people.irma, ageLabel: "2d ago", at: "2026-12-18T12:00:00Z", relayed: true, status: "pending" },
];

const swatchCopy = { none: "no accent" } satisfies Record<Parameters<AccentSwatchRowTranslate>[0], string>;
const translateSwatch: AccentSwatchRowTranslate = key => swatchCopy[key];
const swatchOptions: readonly AccentSwatchOption[] = (["pink", "violet", "blue", "teal"] as const).map(tone => ({ value: tone, label: tone, tone }));

const meta = {
  title: "Scenarios/Panel/Social panel",
  parameters: {
    haruspex: { flow: "panel", previewOnly: true, needs: ["peer.friendDirectory", "peer.presence", "peer.friendGroups", "peer.relayMarker", "peer.requestInbox", "peer.transfers", "peer.setProfile"] },
  },
  args: {
    "nancy.onAdd": fn(), "nancy.onRequests": fn(), "nancy.onTransfers": fn(), "nancy.onProfile": fn(), "nancy.onSelectTab": fn(),
    "sluggo.onAdd": fn(), "sluggo.onRequests": fn(), "sluggo.onTransfers": fn(), "sluggo.onProfile": fn(), "sluggo.onSelectTab": fn(),
    "fritzi.onAdd": fn(), "fritzi.onRequests": fn(), "fritzi.onTransfers": fn(), "fritzi.onProfile": fn(), "fritzi.onSelectTab": fn(),
    "nancy.onSelectFriend": fn(), "nancy.onToggleGroup": fn(),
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
            primaryAction={<button type="button" class="hx-button hx-button--primary" style={{ width: "100%" }} onClick={() => args["nancy.onAdd"]()}>add friend</button>}
          >
            <For each={ungrouped}>{row}</For>
            <For each={grouped}>{group => (
              <FriendGroupSection
                heading={group.label} count={group.names.length} open tone={group.id === "hub nodes" ? "hub" : "default"}
                onToggle={args["nancy.onToggleGroup"]}
              >
                <For each={group.names}>{row}</For>
              </FriendGroupSection>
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
            <AccentSwatchRow label="accent" options={swatchOptions} selected={people.fritzi.tone} translate={translateSwatch} onSelect={args["fritzi.onAccentSelect"]} />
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
