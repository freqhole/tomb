import type { PresenceAudience } from "../../../peer/api.js";
import { useT } from "../i18n/context.jsx";
import { SegmentedChoice } from "./segmented-choice.jsx";

export interface PresenceAudienceChoiceProps {
  value: PresenceAudience;
  onChange: (value: PresenceAudience) => void;
}

export function PresenceAudienceChoice(props: PresenceAudienceChoiceProps) {
  const t = useT();
  return (
    <SegmentedChoice
      class="hx-network-choice"
      label={t("settings-presence-heading")}
      options={(["friends", "everyone", "nobody"] as const).map(value => ({ value, label: t(`settings-presence-${value}`) }))}
      value={props.value}
      description={t(`settings-presence-${props.value}-detail`)}
      onChange={props.onChange}
    />
  );
}
