import { storyTranslator } from "../../_support/pseudo";
import {
  PanelPopover, PanelToolbar, SettingsScreen, useT, type PanelTab, type PersonView, type SettingsScreenProps,
} from "@freqhole/haruspex/solid/ui";
import type { JSX } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, fn, userEvent, within } from "storybook/test";
import { people } from "../../_data/cast";
import { Pane, Stage } from "../../_stage/stage";
import { panelTabs } from "../../components/panel-shell/fixtures";
import { confirmationWord, consequences, settingsToggles } from "../../components/settings/fixtures";

const shellKeys = ["onRequests", "onProfile", "onSelectTab"] as const;
const settingsKeys = [
  "onStart", "onStop", "onProfileVisibilityChange", "onIncomingRequestsChange", "onToggle",
  "onExport", "onRequestDestroy", "onTypedChange", "onConfirmDestroy", "onCancelDestroy",
] as const;
type Shell = { onRequests: () => void; onProfile: () => void; onSelectTab: (tab: PanelTab) => void };
type Handlers = Shell & Pick<SettingsScreenProps, (typeof settingsKeys)[number]>;
type HandlerKey = keyof Handlers;
const panes = ["nancy", "rollo", "phil"] as const;
type PaneName = (typeof panes)[number];
type ScenarioArgs = { [K in `${PaneName}.${HandlerKey}`]: K extends `${PaneName}.${infer H extends HandlerKey}` ? Handlers[H] : never };

const handlerKeys = [...shellKeys, ...settingsKeys];
const scenarioArgs = Object.fromEntries(panes.flatMap(p => handlerKeys.map(k => [`${p}.${k}`, fn()]))) as Record<keyof ScenarioArgs, ReturnType<typeof fn>>;
const handlers = (args: ScenarioArgs, p: PaneName) => Object.fromEntries(handlerKeys.map(k => [k, args[`${p}.${k}`]])) as Handlers;

function Panel(props: { me: PersonView; online: boolean; on: Handlers; children: JSX.Element }) {
  return (
    <>
      <PanelToolbar
        me={props.me} presence={props.online ? "online" : "offline"} requestCount={0}
        onRequests={props.on.onRequests} onProfile={props.on.onProfile}
      />
      <PanelPopover ariaLabel={`${props.me.name}'s panel`} tabs={panelTabs} selected="settings" onSelect={props.on.onSelectTab}>
        {props.children}
      </PanelPopover>
    </>
  );
}

function Settings(props: { args: ScenarioArgs; name: PaneName; online: boolean; confirmOpen: boolean; typed: string }) {
  const t = useT();
  const on = handlers(props.args, props.name);
  return (
    <Panel me={people[props.name]} online={props.online} on={on}>
      <SettingsScreen
        {...on}
        connection={props.online ? { status: "online", address: "198.51.100.24:7420" } : { status: "offline" }}
        profileVisibility="friends" incomingRequests="everyone" toggles={settingsToggles(t)}
        backup={{ lastExportLabel: t("settings-backup-last-export", { date: "nov 2, 2026" }) }}
        danger={{ confirmOpen: props.confirmOpen, typed: props.typed, confirmationWord, consequences }}
        hideHeading
      />
    </Panel>
  );
}

const meta = {
  title: "Scenarios/Settings/Settings and destroy",
  parameters: { haruspex: { flow: "settings", needs: ["peer.settings", "peer.connectionControl", "peer.backupExport", "peer.destroyIdentity"] } },
  args: scenarioArgs,
  render: args => (
    <Stage ariaLabel="settings and destroying an identity">
      <Pane cast="nancy" name={`${people.nancy.name} · settings`}>
        <Settings args={args} name="nancy" online confirmOpen={false} typed="" />
      </Pane>
      <Pane cast="rollo" name={`${people.rollo.name} · typing the confirmation`}>
        <Settings args={args} name="rollo" online={false} confirmOpen typed="destr" />
      </Pane>
      <Pane cast="phil" name={`${people.phil.name} · ready to destroy`}>
        <Settings args={args} name="phil" online confirmOpen typed={confirmationWord} />
      </Pane>
    </Stage>
  ),
} satisfies Meta<ScenarioArgs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const StopAndDestroy: Story = {
  play: async ({ canvasElement, args, globals }) => {
    const t = storyTranslator(globals.locale);
    const canvas = within(canvasElement);
    const sheet = (name: string) => within(within(canvas.getByRole("region", { name: `${name}'s panel` })).getByRole("alertdialog"));
    await expect(sheet(people.rollo.name).getByRole("button", { name: t("settings-danger-confirm-action") })).toBeDisabled();
    const philDestroy = sheet(people.phil.name).getByRole("button", { name: t("settings-danger-confirm-action") });
    await expect(philDestroy).toBeEnabled();
    await userEvent.click(philDestroy);
    await expect(args["phil.onConfirmDestroy"]).toHaveBeenCalledTimes(1);
    await userEvent.click(within(canvas.getByRole("region", { name: "nancy's panel" })).getByRole("button", { name: t("settings-connection-stop") }));
    await expect(args["nancy.onStop"]).toHaveBeenCalledTimes(1);
  },
};
