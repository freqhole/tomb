import type { FriendPresence } from "../../../panel/view-models/friend-list.js";
import { joinClasses } from "../join-classes.js";

export interface PresenceDotClasses {
  root?: string;
  dot?: string;
  label?: string;
}

export interface PresenceDotProps {
  presence: FriendPresence;
  class?: string;
  classes?: PresenceDotClasses;
}

export function PresenceDot(props: PresenceDotProps) {
  return (
    <span class={joinClasses("hx-presence", props.classes?.root, props.class)} data-presence={props.presence}>
      <span class={joinClasses("hx-presence__dot", props.classes?.dot)} aria-hidden="true" />
      <span class={props.classes?.label}>{props.presence}</span>
    </span>
  );
}
