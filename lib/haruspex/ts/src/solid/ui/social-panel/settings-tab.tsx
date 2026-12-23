import { Show } from "solid-js";
import type { Peer, PeerSnapshot } from "../../../peer/api.js";
import { useT } from "../i18n/context.jsx";
import { PresenceAudienceChoice } from "../settings/presence-audience-choice.jsx";
import { ReachabilityChoice } from "../settings/reachability-choice.jsx";

export function SettingsTab(props: {
  view: Pick<PeerSnapshot, "presence" | "reachability">;
  onLinkDevice?: () => void;
  setAudience: (...args: Parameters<Peer["setPresenceAudience"]>) => void;
  setReachability: (...args: Parameters<Peer["setReachability"]>) => void;
}) {
  const t = useT();
  return (
    <div class="hx-settings">
      <ReachabilityChoice value={props.view.reachability} onChange={props.setReachability} />
      <PresenceAudienceChoice value={props.view.presence.audience} onChange={props.setAudience} />
      <Show when={props.onLinkDevice}>{link => (
        <button type="button" class="hx-button hx-button--primary" onClick={() => link()()}>{t("devices-link-device")}</button>
      )}</Show>
    </div>
  );
}
