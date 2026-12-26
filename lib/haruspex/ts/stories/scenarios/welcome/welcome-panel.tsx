import { SocialPanel, Workspace, UiI18nProvider, useT } from "@freqhole/haruspex/solid/ui";
import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { shareItems } from "../../components/inbox/fixtures";
import { richDevices } from "../../components/devices/fixtures";
import { castKey } from "@freqhole/haruspex/testing";
import { castNames, people } from "../../_data/cast";
import { createSampleAppDirectory } from "../../_data/apps/sample-apps";
import { connectedApps } from "../../_stage/app-consent-example";
import { DeviceManagementScenario } from "../devices/device-management-scenario";
import { closeSocialScenarioWorld, type SocialScenarioWorld } from "../friends/scenario-world";
import { createWelcomeDemoWorld } from "./welcome-world";
import "./welcome.css";

function WelcomeDemo(props: { world: SocialScenarioWorld; workspace?: boolean }) {
  const [apps, setApps] = createSignal(connectedApps);
  // the sample apps speak in the world's identity ids, like the rest of the panel.
  const person = (name: keyof typeof people) => ({ ...people[name], id: castKey(name) });
  const appDirectory = createSampleAppDirectory(person, castNames);
  const [shares, setShares] = createSignal(shareItems);
  const [deviceStatus, setDeviceStatus] = createSignal("");
  const devices = <>
    <DeviceManagementScenario bare initialModel={richDevices} onStatus={setDeviceStatus} />
    <Show when={deviceStatus()}><p role="status" class="sb-welcome__status">{deviceStatus()}</p></Show>
  </>;
  // the sample world runs on its own clock, so dates like "today" read from it.
  const translate = useT();
  const Panel = props.workspace ? Workspace : SocialPanel;
  return <UiI18nProvider translate={translate} now={() => props.world.env.clock.now()}>
    <Panel peer={props.world.peers.nancy} chat="tab" devices={devices}
    appDirectory={appDirectory}
    apps={{ apps: apps(), onRevoke: id => setApps(current => current.filter(app => app.id !== id)) }}
    shares={{ shares: shares(), onAction: (id, action) => {
      if (action === "dismiss") setShares(current => current.filter(share => share.id !== id));
      else setShares(current => current.map(share => share.id === id ? { ...share, unread: false } : share));
    }, onMarkAllRead: () => setShares(current => current.map(share => ({ ...share, unread: false }))) }} />
  </UiI18nProvider>;
}

/** the welcome sample in the popover panel, or in the responsive workspace when `workspace` is set. */
export function WelcomePanel(props: { workspace?: boolean }) {
  const [world, setWorld] = createSignal<SocialScenarioWorld>();
  const [error, setError] = createSignal<string>();
  let disposed = false;
  onMount(() => {
    void createWelcomeDemoWorld().then(async current => {
      if (disposed) await closeSocialScenarioWorld(current);
      else setWorld(current);
    }).catch(cause => {
      console.error("could not prepare welcome sample", cause);
      if (!disposed) setError(cause instanceof Error ? cause.message : String(cause));
    });
  });
  onCleanup(() => {
    disposed = true;
    const current = world();
    if (current) void closeSocialScenarioWorld(current).catch(cause => console.error("could not close welcome sample", cause));
  });
  return (
    <div class={props.workspace ? "sb-welcome sb-welcome--workspace" : "sb-welcome"}>
      <Show when={!error()} fallback={<p role="alert">{error()}</p>}>
        <Show when={world()} fallback={<p role="status">preparing nancy's sample</p>}>
          {current => <WelcomeDemo world={current()} workspace={props.workspace} />}
        </Show>
      </Show>
    </div>
  );
}
