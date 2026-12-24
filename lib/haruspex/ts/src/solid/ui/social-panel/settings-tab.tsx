import { createSignal } from "solid-js";
import type { Peer, PeerSnapshot } from "../../../peer/api.js";
import type { SecurityDevicesSectionProps } from "../devices/security-devices.jsx";
import { SettingsHub, type SettingsHubProps, type SettingsHubScreen } from "../settings/hub/settings-hub.jsx";
import type { DangerZoneProps } from "../settings/danger-zone.jsx";

export function SettingsTab(props: {
  view: Pick<PeerSnapshot, "presence" | "reachability">;
  onLinkDevice?: () => void;
  security?: SecurityDevicesSectionProps;
  requests?: SettingsHubProps["requests"];
  connections?: SettingsHubProps["connections"];
  danger?: DangerZoneProps;
  setAudience: (...args: Parameters<Peer["setPresenceAudience"]>) => void;
  setReachability: (...args: Parameters<Peer["setReachability"]>) => void;
}) {
  const [screen, setScreen] = createSignal<SettingsHubScreen | null>(null);
  return (
    <SettingsHub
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
      onLinkDevice={props.onLinkDevice}
      requests={props.requests}
      connections={props.connections}
      security={props.security}
      danger={props.danger}
    />
  );
}
