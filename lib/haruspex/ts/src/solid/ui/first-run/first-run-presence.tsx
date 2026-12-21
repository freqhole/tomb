import type { PresenceAudience } from "../../../social/profile/presence.js";
import { joinClasses } from "../join-classes.js";
import { SegmentedChoice, type SegmentedChoiceClasses } from "../settings/segmented-choice.jsx";

export type FirstRunPresenceTranslate = (key: "label.presence" | `audience.${PresenceAudience}` | "action.confirm-presence" | "action.back") => string;

export interface FirstRunPresenceClasses {
  choice?: SegmentedChoiceClasses;
  actions?: string;
  action?: string;
}

export interface FirstRunPresenceProps {
  audience: PresenceAudience;
  translate: FirstRunPresenceTranslate;
  onSelect: (audience: PresenceAudience) => void;
  onNext: () => void;
  onBack: () => void;
  class?: string;
  classes?: FirstRunPresenceClasses;
}

const audiences: readonly PresenceAudience[] = ["friends", "everyone", "nobody"];

/** the "who can see me online" step of first run; the host holds the audience and starts it at friends. */
export function FirstRunPresence(props: FirstRunPresenceProps) {
  const actionClass = () => joinClasses("hx-first-run__action", props.classes?.action);
  return (
    <div class={joinClasses("hx-first-run__presence", props.class)}>
      <SegmentedChoice
        label={props.translate("label.presence")}
        options={audiences.map(value => ({ value, label: props.translate(`audience.${value}`) }))}
        value={props.audience}
        onChange={props.onSelect}
        classes={props.classes?.choice}
      />
      <div class={joinClasses("hx-first-run__actions", props.classes?.actions)}>
        <button class={actionClass()} data-primary type="button" onClick={() => props.onNext()}>{props.translate("action.confirm-presence")}</button>
        <button class={actionClass()} type="button" onClick={() => props.onBack()}>{props.translate("action.back")}</button>
      </div>
    </div>
  );
}
