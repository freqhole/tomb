import { createSignal, Show, type ComponentProps, type JSX } from "solid-js";
import type { Peer, PeerSnapshot } from "../../../peer/api.js";
import { ConnectedApps } from "../consent/app-consent.jsx";
import { useT } from "../i18n/context.jsx";
import { BackButton } from "../primitives/index.js";
import { HostBackProvider, type HostBackStep } from "../shared/host-back.jsx";
import { SettingsHub, type SettingsHubProps, type SettingsHubScreen } from "../settings/hub/settings-hub.jsx";

export function SettingsTab(props: {
  view: Pick<PeerSnapshot, "presence" | "reachability" | "self">;
  panel: Pick<SettingsHubProps, "onLinkDevice" | "security"> & {
    devices?: JSX.Element;
    apps?: ComponentProps<typeof ConnectedApps>;
  };
  profile: () => JSX.Element;
  requests?: SettingsHubProps["requests"];
  connections?: SettingsHubProps["connections"];
  danger?: SettingsHubProps["danger"];
  setAudience: (...args: Parameters<Peer["setPresenceAudience"]>) => void;
  setReachability: (...args: Parameters<Peer["setReachability"]>) => void;
}) {
  const [screen, setScreen] = createSignal<SettingsHubScreen | null>(null);
  const [section, setSection] = createSignal<string>();
  const t = useT();
  let hub: HTMLDivElement | undefined;
  let backButton: HTMLButtonElement | undefined;
  // nested screens (an app or a device) hand their own back step to this one button.
  const [steps, setSteps] = createSignal<readonly HostBackStep[]>([]);
  const step = () => steps().at(-1);
  const registry = {
    push: (next: HostBackStep) => {
      setSteps(list => [...list, next]);
      return () => setSteps(list => list.filter(item => item !== next));
    },
  };
  const sections = [
    { id: "profile", label: "profile-view-title", content: props.profile, enabled: () => true },
    { id: "devices", label: "devices-my-devices", content: () => props.panel.devices, enabled: () => !!props.panel.devices },
    { id: "apps", label: "consent-connected-apps", content: () => <ConnectedApps {...props.panel.apps!} />, enabled: () => !!props.panel.apps },
  ] as const;
  const active = () => sections.find(tab => tab.id === section() && tab.enabled());
  const open = (id: string) => {
    setSection(id);
    backButton?.focus();
  };
  const back = () => {
    const nested = step();
    if (nested) {
      nested.run();
      return;
    }
    const previous = section();
    setSection(undefined);
    queueMicrotask(() => hub?.querySelector<HTMLButtonElement>(`[data-tour="settings-${previous}"]`)?.focus());
  };
  return (
    <Show when={active()} keyed fallback={
      <div ref={element => { hub = element; }}>
        <SettingsHub
          leadRows={[{ id: "profile", label: t("profile-view-title"), value: props.view.self.name, onOpen: () => open("profile") }]}
          accountRows={sections.filter(item => item.id !== "profile" && item.enabled())
            .map(item => ({ id: item.id, label: t(item.label), onOpen: () => open(item.id) }))}
          screen={screen()}
          onScreenChange={setScreen}
          reachability={{
            value: props.view.reachability === "open" ? "everyone" : props.view.reachability,
            onChange: value => props.setReachability(value === "everyone" ? "open" : value),
          }}
          presence={{
            value: props.view.presence.audience,
            onChange: props.setAudience,
          }}
          onLinkDevice={props.panel.onLinkDevice}
          requests={props.requests}
          connections={props.connections}
          security={props.panel.security}
          danger={props.danger}
        />
      </div>
    }>{item => <div data-back-layout="host">
      <BackButton ref={element => { backButton = element; }} label={step()?.label ?? t("settings-hub-back")} onClick={back} />
      <HostBackProvider value={registry}>{item.content()}</HostBackProvider>
    </div>}</Show>
  );
}
