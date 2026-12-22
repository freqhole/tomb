import { storyTranslator } from "../../_support/pseudo";
import {
  PanelPopover, PanelToolbar, SettingsScreen, useT, type PanelTab, type PersonView,
  type ReachabilityView, type RelaySettingsProps, type SettingsScreenProps,
} from "@freqhole/haruspex/solid/ui";
import { createSignal, type JSX } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { panelTabs } from "../../components/panel-shell/fixtures";
import { confirmationWord, consequences, relayView, settingsToggles } from "../../components/settings/fixtures";

const shellKeys = ["onRequests", "onProfile", "onSelectTab"] as const;
const settingsKeys = [
  "onStart", "onStop", "onProfileVisibilityChange", "onIncomingRequestsChange", "onToggle",
  "onExport", "onRequestDestroy", "onTypedChange", "onConfirmDestroy", "onCancelDestroy",
] as const;
const relayKeys = ["onHoldsForFriendsChange", "onAddValueChange", "onAdd", "onRemove", "onRemoveConfirm", "onRemoveCancel"] as const;
type Shell = { onRequests: () => void; onProfile: () => void; onSelectTab: (tab: PanelTab) => void };
type Handlers = Shell & Pick<SettingsScreenProps, (typeof settingsKeys)[number]> &
  Pick<RelaySettingsProps, (typeof relayKeys)[number]> & {
    onReachabilityChange: (value: ReachabilityView["value"]) => void;
  };
type HandlerKey = keyof Handlers;
const panes = ["nancy", "sluggo"] as const;
type PaneName = (typeof panes)[number];
type ScenarioArgs = { [K in `${PaneName}.${HandlerKey}`]: K extends `${PaneName}.${infer H extends HandlerKey}` ? Handlers[H] : never };

const handlerKeys = [...shellKeys, ...settingsKeys, ...relayKeys, "onReachabilityChange"] as const;
const scenarioArgs = Object.fromEntries(panes.flatMap(p => handlerKeys.map(k => [`${p}.${k}`, fn()]))) as Record<keyof ScenarioArgs, ReturnType<typeof fn>>;
const handlers = (args: ScenarioArgs, p: PaneName) => Object.fromEntries(handlerKeys.map(k => [k, args[`${p}.${k}`]])) as Handlers;

function Panel(props: { me: PersonView; online: boolean; on: Handlers; children: JSX.Element }) {
  const t = useT();
  return (
    <>
      <PanelToolbar
        me={props.me} presence={props.online ? "online" : "offline"} requestCount={0}
        onRequests={props.on.onRequests} onProfile={props.on.onProfile}
      />
      <PanelPopover ariaLabel={t("settings-scenario-panel", { name: props.me.name })} tabs={panelTabs} selected="settings" onSelect={props.on.onSelectTab}>
        {props.children}
      </PanelPopover>
    </>
  );
}

function Settings(props: { args: ScenarioArgs; name: PaneName; online: boolean; confirmOpen: boolean; typed: string }) {
  const t = useT();
  const on = handlers(props.args, props.name);
  const [reachability, setReachability] = createSignal<ReachabilityView["value"]>("friends");
  const [typed, setTyped] = createSignal(props.typed);
  return (
    <Panel me={people[props.name]} online={props.online} on={on}>
      <SettingsScreen
        {...on}
        connection={props.online ? { status: "online", address: "198.51.100.24:7420" } : { status: "offline" }}
        profileVisibility="friends" incomingRequests="everyone" toggles={settingsToggles(t)}
        reachability={{
          value: reachability(), relayCount: 0,
          onChange: value => { on.onReachabilityChange(value); setReachability(value); },
        }}
        relays={{ ...relayView, relays: [], addValue: "", ...on }}
        backup={{ lastExportLabel: t("settings-backup-last-export", { date: "nov 2, 2026" }) }}
        danger={{ confirmOpen: props.confirmOpen, typed: typed(), confirmationWord, consequences }}
        onTypedChange={value => { on.onTypedChange(value); setTyped(value); }}
        hideHeading
      />
    </Panel>
  );
}

const meta = {
  title: "Scenarios/Settings/Settings and destroy",
  parameters: { haruspex: { flow: "settings", previewOnly: true, needs: ["peer.settings", "peer.connectionControl", "peer.backupExport", "peer.destroyIdentity", "peer.relayPolicy", "peer.relayList"] } },
  args: scenarioArgs,
  render: args => {
    const t = useT();
    return <Stage ariaLabel={t("settings-scenario-heading")}>
      <Pane cast="nancy" name={t("settings-scenario-pane", { name: people.nancy.name })}>
        <Settings args={args} name="nancy" online confirmOpen={false} typed="" />
      </Pane>
      <Pane cast="sluggo" name={t("settings-scenario-pane", { name: people.sluggo.name })}>
        <Settings args={args} name="sluggo" online={false} confirmOpen typed="" />
      </Pane>
    </Stage>;
  },
} satisfies Meta<ScenarioArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const StopAndDestroy: Story = {
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const sluggo = within(canvas.getByRole("region", { name: t("settings-scenario-panel", { name: people.sluggo.name }) }));
    const sheet = within(sluggo.getByRole("alertdialog"));
    const destroy = sheet.getByRole("button", { name: t("settings-danger-confirm-action") });
    await expect(destroy).toBeDisabled();
    await userEvent.type(sheet.getByRole("textbox"), confirmationWord);
    await expect(destroy).toBeEnabled();
    await userEvent.click(destroy);
    await expect(args["sluggo.onConfirmDestroy"]).toHaveBeenCalledTimes(1);
    await userEvent.click(within(canvas.getByRole("region", { name: t("settings-scenario-panel", { name: people.nancy.name }) })).getByRole("button", { name: t("settings-connection-stop") }));
    await expect(args["nancy.onStop"]).toHaveBeenCalledTimes(1);
  },
};

export const NobodyWithWarning: Story = {
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const nancy = within(canvas.getByRole("region", { name: t("settings-scenario-panel", { name: people.nancy.name }) }));
    const sluggo = within(canvas.getByRole("region", { name: t("settings-scenario-panel", { name: people.sluggo.name }) }));
    const choice = within(nancy.getByRole("radiogroup", { name: t("settings-reachability-heading") }));
    await userEvent.click(choice.getByRole("radio", { name: t("settings-reachability-nobody") }));
    await expect(args["nancy.onReachabilityChange"]).toHaveBeenCalledWith("nobody");
    await expect(nancy.getByRole("note")).toHaveTextContent(t("settings-reachability-nobody-warning"));
    await expect(nancy.getByRole("note")).toHaveTextContent(t("settings-reachability-no-relays"));
    await expect(sluggo.queryByRole("note")).not.toBeInTheDocument();
    await expect(args["sluggo.onReachabilityChange"]).not.toHaveBeenCalled();
  },
};
