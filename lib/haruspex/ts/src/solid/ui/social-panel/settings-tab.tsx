import { Show } from "solid-js";
import type { Peer, PeerSnapshot } from "../../../peer/api.js";
import { useT } from "../i18n/context.jsx";
import { PresenceAudienceChoice } from "../settings/presence-audience-choice.jsx";
import { ReachabilityChoice } from "../settings/reachability-choice.jsx";
import { SecurityDevicesSection, type SecurityDevicesSectionProps } from "../devices/security-devices.jsx";

export function SettingsTab(props: {
  view: Pick<PeerSnapshot, "presence" | "reachability">;
  onLinkDevice?: () => void;
  security?: SecurityDevicesSectionProps;
  setAudience: (...args: Parameters<Peer["setPresenceAudience"]>) => void;
  setReachability: (...args: Parameters<Peer["setReachability"]>) => void;
}) {
  const t = useT();
  return (
    <div class="hx-settings">
      <section class="hx-settings__section" data-section="connection">
        <h3 class="hx-settings__section-heading">{t("settings-section-connection")}</h3>
        <ReachabilityChoice value={props.view.reachability} onChange={props.setReachability} />
      </section>
      <section class="hx-settings__section" data-section="privacy">
        <h3 class="hx-settings__section-heading">{t("settings-section-privacy")}</h3>
        <PresenceAudienceChoice value={props.view.presence.audience} onChange={props.setAudience} />
      </section>
      <Show when={props.security}>{security => <SecurityDevicesSection {...security()} />}</Show>
      <Show when={props.onLinkDevice && !props.security}>
        <button type="button" class="hx-button hx-button--primary" onClick={() => props.onLinkDevice?.()}>{t("devices-link-device")}</button>
      </Show>
    </div>
  );
}
