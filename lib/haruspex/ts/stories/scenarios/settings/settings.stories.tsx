import { PanelPopover, PanelToolbar, SettingsHub, useT, type SettingsHubScreen } from "@freqhole/haruspex/solid/ui";
import { createSignal } from "solid-js";
import type { Meta, StoryObj } from "storybook-solidjs-vite";
import { expect, userEvent, within } from "storybook/test";
import { people } from "../../_data/cast";
import { storyTranslator } from "../../_support/pseudo";
import { Pane, Stage } from "../../_stage/stage";
import { panelTabs } from "../../components/panel-shell/fixtures";

function SettingsPanel(props: { initialReachability?: "everyone" | "friends" | "nobody" }) {
  const t = useT();
  const [screen, setScreen] = createSignal<SettingsHubScreen | null>(null);
  const [reachability, setReachability] = createSignal<"everyone" | "friends" | "nobody">(props.initialReachability ?? "friends");
  const [presence, setPresence] = createSignal<"everyone" | "friends" | "nobody">("friends");
  const [requests, setRequests] = createSignal<"allowed" | "not_allowed">("allowed");
  const [relays, setRelays] = createSignal([
    { id: "relay", label: "city relay", mayDeliverRequests: true },
    { id: "lychgate", label: "family lychgate", mayDeliverRequests: false },
  ]);
  return (
    <>
      <PanelToolbar me={people.nancy} presence="online" requestCount={0} />
      <PanelPopover
        ariaLabel={t("settings-scenario-panel", { name: people.nancy.name })}
        tabs={panelTabs}
        selected="settings"
        onSelect={() => setScreen(null)}
      >
        <SettingsHub
          screen={screen()}
          onScreenChange={setScreen}
          reachability={{ value: reachability(), onChange: setReachability }}
          presence={{ value: presence(), onChange: setPresence }}
          requests={{ value: requests(), onChange: setRequests }}
          connections={{
            relays: relays(),
            onRelayChange: (id, mayDeliverRequests) => setRelays(values =>
              values.map(relay => relay.id === id ? { ...relay, mayDeliverRequests } : relay)),
          }}
          security={{
            devices: [
              { id: "laptop", name: "nancy's laptop", kind: "this-device", active: true, current: true },
              { id: "phone", name: "nancy's phone", kind: "phone", active: true },
            ],
            onLinkDevice: () => {},
            onRename: () => {},
            onReplaceKey: () => {},
            onRemove: () => {},
            onLostOrStolen: () => {},
            onAddSecurityKey: () => {},
          }}
        />
      </PanelPopover>
    </>
  );
}

function SettingsStage(props: { initialReachability?: "everyone" | "friends" | "nobody" }) {
  const t = useT();
  return (
    <Stage ariaLabel={t("settings-title")}>
      <Pane cast="nancy" name={t("settings-scenario-pane", { name: people.nancy.name })}>
        <SettingsPanel initialReachability={props.initialReachability} />
      </Pane>
    </Stage>
  );
}

const meta = {
  title: "Scenarios/Settings/Settings tab",
  parameters: { haruspex: { flow: "settings", previewOnly: true, needs: ["peer.settings"] } },
} satisfies Meta;

export default meta;
type Story = StoryObj;

export const Home: Story = {
  render: () => <SettingsStage />,
};

export const NobodyOnThisDevice: Story = {
  render: () => <SettingsStage initialReachability="nobody" />,
};

export const StablePanelSize: Story = {
  render: () => <SettingsStage />,
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const panel = within(canvasElement).getByRole("region", { name: t("settings-scenario-panel", { name: people.nancy.name }) });
    const initial = panel.getBoundingClientRect();
    await userEvent.click(within(panel).getByRole("button", { name: /who can reach this device/ }));
    await expect(within(panel).getByRole("heading", { name: "who can reach this device" })).toBeVisible();
    const focused = panel.getBoundingClientRect();
    await expect(Math.round(focused.width)).toBe(Math.round(initial.width));
    await expect(Math.round(focused.height)).toBe(Math.round(initial.height));
  },
};

export const NobodyShowsBanner: Story = {
  ...NobodyOnThisDevice,
  play: async ({ canvasElement, globals }) => {
    const t = storyTranslator(globals.locale);
    const panel = within(canvasElement).getByRole("region", {
      name: t("settings-scenario-panel", { name: people.nancy.name }),
    });
    await expect(within(panel).getByRole("note")).toHaveTextContent("this device is not answering anyone");
    await expect(within(panel).getByRole("button", { name: /friend requests/ })).toBeDisabled();
  },
};
