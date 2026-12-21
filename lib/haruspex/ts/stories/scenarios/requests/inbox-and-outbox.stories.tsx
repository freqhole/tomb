import {
  PanelPopover, PanelToolbar, RequestBox, type PanelTab, type RequestBoxOutboxGroupView, type RequestBoxProps, type RequestItemView,
} from "@freqhole/haruspex/solid/ui";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { panelTabs, translatePanelToolbar } from "../../components/panel-shell/fixtures";
import { requestItems, translateBox } from "../../components/requests/box-fixtures";

type Handlers = {
  onAdd: () => void; onRequests: () => void; onTransfers: () => void; onProfile: () => void; onSelectTab: (tab: PanelTab) => void;
  onSelectBox: RequestBoxProps["onSelect"]; onToggleResolved: RequestBoxProps["onToggleResolved"];
  onClearAll: RequestBoxProps["onClearAll"]; onRequestAction: RequestBoxProps["onAction"];
};
type HandlerKey = keyof Handlers;
const handlerKeys: readonly HandlerKey[] = ["onAdd", "onRequests", "onTransfers", "onProfile", "onSelectTab", "onSelectBox", "onToggleResolved", "onClearAll", "onRequestAction"];
const panes = ["nancy", "sluggo", "oona"] as const;
type PaneName = (typeof panes)[number];
type ScenarioArgs = { [K in `${PaneName}.${HandlerKey}`]: K extends `${PaneName}.${infer H extends HandlerKey}` ? Handlers[H] : never };

const scenarioArgs = Object.fromEntries(panes.flatMap(p => handlerKeys.map(k => [`${p}.${k}`, fn()]))) as Record<keyof ScenarioArgs, ReturnType<typeof fn>>;
const handlers = (args: ScenarioArgs, p: PaneName) => Object.fromEntries(handlerKeys.map(k => [k, args[`${p}.${k}`]])) as Handlers;

const tile = (person: RequestItemView["person"]) => ({ initials: person.initials, tone: person.tone });
const nancyOutbox: readonly RequestBoxOutboxGroupView[] = [
  {
    id: "waiting", label: "request received, waiting for a response", items: [
      { id: "out-sluggo-waiting", direction: "outgoing", title: "friend request", tile: tile(people.sluggo), person: people.sluggo, ageLabel: "1d ago", at: "2026-12-19T16:00:00Z", status: "waiting" },
      requestItems.outgoingWaitingOona,
    ],
  },
  { id: "expired", label: "expired", items: [requestItems.outgoingExpiredOld] },
];
const sluggoInbox: readonly RequestItemView[] = [
  { id: "in-nancy", direction: "incoming", title: "friend request", message: "saw you at the swap meet", tile: tile(people.nancy), person: people.nancy, ageLabel: "1d ago", at: "2026-12-19T16:00:00Z", status: "pending" },
  requestItems.incomingRelayed,
];
const oonaInbox: readonly RequestItemView[] = [
  { id: "in-irma-accepted", direction: "incoming", title: "join request", tile: tile(people.irma), person: people.irma, ageLabel: "4d ago", at: "2026-12-16T10:00:00Z", status: "accepted" },
];

function Requests(props: { args: ScenarioArgs; name: PaneName; requestCount: number } & Pick<RequestBoxProps, "selected" | "inbox" | "outboxGroups" | "showResolved">) {
  const on = handlers(props.args, props.name);
  return (
    <>
      <PanelToolbar
        me={people[props.name]} presence="online" requestCount={props.requestCount} active="requests" translate={translatePanelToolbar}
        onAdd={on.onAdd} onRequests={on.onRequests} onTransfers={on.onTransfers} onProfile={on.onProfile}
      />
      <PanelPopover
        ariaLabel={`${props.name}'s panel`} selected="requests" onSelect={on.onSelectTab}
        tabs={panelTabs.map(tab => (tab.id === "requests" ? { ...tab, count: props.requestCount } : tab))}
      >
        <RequestBox
          selected={props.selected} inbox={props.inbox} outboxGroups={props.outboxGroups} showResolved={props.showResolved}
          inboxCount={props.inbox.filter(item => item.status === "pending").length} translate={translateBox}
          onSelect={on.onSelectBox} onToggleResolved={on.onToggleResolved} onClearAll={on.onClearAll} onAction={on.onRequestAction}
        />
      </PanelPopover>
    </>
  );
}

const meta = {
  title: "Scenarios/Requests/Inbox and outbox",
  parameters: { haruspex: { flow: "F3", needs: ["peer.requestInbox", "peer.requestOutcomes", "peer.requestExpiry", "peer.resendRequest", "peer.relayMarker"] } },
  args: scenarioArgs,
  render: args => (
    <Stage ariaLabel="request inboxes and outboxes">
      <Pane name={`${people.nancy.name} · outbox`}>
        <Requests args={args} name="nancy" requestCount={0} selected="outbox" inbox={[]} outboxGroups={nancyOutbox} showResolved={false} />
      </Pane>
      <Pane name={`${people.sluggo.name} · inbox`}>
        <Requests args={args} name="sluggo" requestCount={2} selected="inbox" inbox={sluggoInbox} outboxGroups={[]} showResolved={false} />
      </Pane>
      <Pane name={`${people.oona.name} · resolved`}>
        <Requests args={args} name="oona" requestCount={0} selected="inbox" inbox={oonaInbox} outboxGroups={[]} showResolved />
      </Pane>
    </Stage>
  ),
} satisfies Meta<ScenarioArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const WaitingAndExpired: Story = {
  play: async ({ canvasElement, args }) => {
    const nancyPanel = within(canvasElement).getByRole("region", { name: "nancy's panel" });
    const nancy = within(nancyPanel);
    await expect(nancy.getByText("request received, waiting for a response (2)")).toBeVisible();
    await expect(nancy.getByText("expired (1)")).toBeVisible();
    await expect(nancyPanel).not.toHaveTextContent("sending");
    await userEvent.click(nancy.getByRole("button", { name: "resend" }));
    await expect(args["nancy.onRequestAction"]).toHaveBeenCalledWith("resend", requestItems.outgoingExpiredOld.id);
  },
};
