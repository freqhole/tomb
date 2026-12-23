import { Show } from "solid-js";
import type { ReachabilityView } from "../../../panel/view-models/settings.js";
import { useT } from "../i18n/context.jsx";
import { SegmentedChoice } from "./segmented-choice.jsx";

export interface ReachabilityChoiceProps extends Omit<ReachabilityView, "relayCount"> {
  relayCount?: number;
  onChange: (value: ReachabilityView["value"]) => void;
}

export function ReachabilityChoice(props: ReachabilityChoiceProps) {
  const t = useT();
  return (
    <div class="hx-network-choice">
      <SegmentedChoice
        label={t("settings-reachability-heading")}
        options={(["open", "friends", "nobody"] as const).map(value => ({ value, label: t(`settings-reachability-${value}`) }))}
        value={props.value}
        description={t(`settings-reachability-${props.value}-detail`)}
        onChange={props.onChange}
      />
      <Show when={props.value === "nobody"}>
        <div role="note" class="hx-network-choice__warning">
          <Show when={props.relayCount === 0}>
            <strong>{t("settings-reachability-no-relays")}</strong>
          </Show>
          <p>{t(props.relayCount === undefined ? "settings-reachability-nobody-no-presence" : "settings-reachability-nobody-warning")}</p>
        </div>
      </Show>
    </div>
  );
}
