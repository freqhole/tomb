import type { RequestsAnswer } from "../../../peer/api.js";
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
  requests?: RequestsAnswer;
  onSelect: (audience: PresenceAudience) => void;
  onRequestsChange?: (requests: RequestsAnswer) => void;
  onNext: () => void;
  onBack: () => void;
  class?: string;
  classes?: FirstRunPresenceClasses;
}

const audiences: readonly PresenceAudience[] = ["friends", "everyone", "nobody"];
const requests = [["allowed", "allowed"], ["not_allowed", "not-allowed"]] as const;

/** the privacy step of first run; the host holds both answers. */
export function FirstRunPresence(props: FirstRunPresenceProps) {
  const t = useT();
  const actionClass = () => joinClasses("hx-first-run__action", props.classes?.action);
  return (
    <div class={joinClasses("hx-first-run__presence", props.class)}>
      <SegmentedChoice
        label={t("first-run-label-requests")}
        options={requests.map(([value, key]) => ({
          value,
          label: t(`first-run-requests-${key}`),
          detail: t(`first-run-requests-${key}-detail`),
        }))}
        value={props.requests ?? "allowed"}
        onChange={value => props.onRequestsChange?.(value)}
        classes={props.classes?.choice}
      />
      <SegmentedChoice
        label={t("first-run-label-presence")}
        options={audiences.map(value => ({
          value,
          label: t(`first-run-audience-${value}`),
          detail: t(`first-run-audience-${value}-detail`),
        }))}
        value={props.audience}
        onChange={props.onSelect}
        classes={props.classes?.choice}
      />
      <div class={joinClasses("hx-actions", props.classes?.actions)}>
        <BackButton class={props.classes?.action} label={t("first-run-action-back")} onClick={() => props.onBack()} />
        <button class={actionClass()} data-primary type="button" onClick={() => props.onNext()}>{t("first-run-action-confirm-presence")}</button>
      </div>
    </div>
  );
}
