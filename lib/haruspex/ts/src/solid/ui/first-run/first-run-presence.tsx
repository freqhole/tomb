import type { PresenceAudience } from "../../../social/profile/presence.js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
import { BackButton } from "../primitives/index.js";
import { SegmentedChoice, type SegmentedChoiceClasses } from "../settings/segmented-choice.jsx";

export interface FirstRunPresenceClasses {
  choice?: SegmentedChoiceClasses;
  actions?: string;
  action?: string;
}

export interface FirstRunPresenceProps {
  audience: PresenceAudience;
  onSelect: (audience: PresenceAudience) => void;
  onNext: () => void;
  onBack: () => void;
  class?: string;
  classes?: FirstRunPresenceClasses;
}

const audiences: readonly PresenceAudience[] = ["friends", "everyone", "nobody"];

/** the "who can see me online" step of first run; the host holds the audience and starts it at friends. */
export function FirstRunPresence(props: FirstRunPresenceProps) {
  const t = useT();
  const actionClass = () => joinClasses("hx-first-run__action", props.classes?.action);
  return (
    <div class={joinClasses("hx-first-run__presence", props.class)}>
      <SegmentedChoice
        label={t("first-run-label-presence")}
        options={audiences.map(value => ({ value, label: t(`first-run-audience-${value}`) }))}
        value={props.audience}
        onChange={props.onSelect}
        classes={props.classes?.choice}
      />
      <div class={joinClasses("hx-first-run__actions", props.classes?.actions)}>
        <button class={actionClass()} data-primary type="button" onClick={() => props.onNext()}>{t("first-run-action-confirm-presence")}</button>
        <BackButton class={props.classes?.action} label={t("first-run-action-back")} onClick={() => props.onBack()} />
      </div>
    </div>
  );
}
