import { createEffect, createMemo, createSignal, Show, untrack, useContext, type ComponentProps, type JSX } from "solid-js";
import type { PeerSnapshot, SettingsPatch } from "../../../peer/api.js";
import { privacySettingsView } from "../../../panel/view-models/settings.js";
import { ConnectedApps } from "../consent/app-consent.jsx";
import { useT } from "../i18n/context.jsx";
import { BackButton } from "../primitives/index.js";
import { HostBackProvider, type HostBackStep } from "../shared/host-back.jsx";
import { SettingsHub, type SettingsHubProps, type SettingsHubScreen } from "../settings/hub/settings-hub.jsx";
import { WorkspaceDetail, WorkspaceLayout } from "./workspace-layout.jsx";

export function SettingsTab(props: {
  view: Pick<PeerSnapshot, "settings" | "self">;
  panel: Pick<SettingsHubProps, "onLinkDevice" | "security"> & {
    devices?: JSX.Element;
    apps?: ComponentProps<typeof ConnectedApps>;
  };
  profile: (options?: { statusRequest?: () => number }) => JSX.Element;
  connections?: SettingsHubProps["connections"];
  danger?: SettingsHubProps["danger"];
  backup?: SettingsHubProps["backup"];
  update: (patch: SettingsPatch) => void;
}) {
  const [screen, setScreen] = createSignal<SettingsHubScreen | null>(null);
  const [section, setSection] = createSignal<string>();
  const [statusRequest, setStatusRequest] = createSignal(0);
  const t = useT();
  const layout = useContext(WorkspaceLayout);
  const privacy = createMemo(() => privacySettingsView(props.view.settings, props.update));
  const reach = () => {
    const value = privacy().reachability.value;
    return value === "open" ? "everyone" : value;
  };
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
    { id: "profile", label: "profile-view-title", content: () => props.profile({ statusRequest }), enabled: () => true },
    { id: "devices", label: "devices-my-devices", content: () => props.panel.devices, enabled: () => !!props.panel.devices },
    { id: "apps", label: "consent-connected-apps", content: () => <ConnectedApps {...props.panel.apps!} />, enabled: () => !!props.panel.apps },
  ] as const;
  const active = () => sections.find(tab => tab.id === section() && tab.enabled());
  const open = (id: string) => {
    layout?.activate?.();
    setScreen(null);
    setStatusRequest(0);
    setSection(id);
    backButton?.focus();
  };
  // the workspace footer opens the profile, or its status editor, from outside this list.
  createEffect(() => {
    const request = layout?.profileRequest?.();
    if (!request) return;
    untrack(() => {
      setScreen(null);
      setSection("profile");
      setStatusRequest(count => request.status ? count + 1 : 0);
      layout?.onProfileRequestHandled?.();
    });
  });
  const back = () => {
    const nested = step();
    if (nested) {
      nested.run();
      return;
    }
    const previous = section();
    setStatusRequest(0);
    setSection(undefined);
    queueMicrotask(() => hub?.querySelector<HTMLButtonElement>(`[data-tour="settings-${previous}"]`)?.focus());
  };
  return (
    <>
    <Show when={layout?.wide() || !active()}>
      <div ref={element => { hub = element; }}>
        <SettingsHub
          leadRows={[{ id: "profile", label: t("profile-view-title"), value: props.view.self.name, onOpen: () => open("profile") }]}
          accountRows={sections.filter(item => item.id !== "profile" && item.enabled())
            .map(item => ({ id: item.id, label: t(item.label), onOpen: () => open(item.id) }))}
          screen={screen()}
          onScreenChange={value => {
            if (value) {
              layout?.activate?.();
              setSection(undefined);
            }
            setScreen(value);
          }}
          reachability={{
            ...privacy().reachability,
            value: reach(),
            onChange: value => privacy().reachability.onChange(value === "everyone" ? "open" : value),
          }}
          presence={privacy().presence}
          onLinkDevice={props.panel.onLinkDevice}
          requests={privacy().requests}
          connections={props.connections}
          security={props.panel.security}
          backup={props.backup}
          danger={props.danger}
        />
      </div>
    </Show>
    <Show when={active()} keyed>{item => <WorkspaceDetail><div data-back-layout="host">
      <BackButton ref={element => { backButton = element; }} label={step()?.label ?? t("settings-hub-back")} onClick={back} />
      <HostBackProvider value={registry}>{item.content()}</HostBackProvider>
    </div></WorkspaceDetail>}</Show>
    </>
  );
}
