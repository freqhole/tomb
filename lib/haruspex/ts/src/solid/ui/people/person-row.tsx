import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { joinClasses } from "../join-classes.js";

export interface PersonRowClasses {
  root?: string;
  avatar?: string;
  copy?: string;
  name?: string;
  description?: string;
}

export interface PersonRowProps {
  person: PersonView;
  class?: string;
  classes?: PersonRowClasses;
}

export function PersonRow(props: PersonRowProps) {
  return (
    <div class={joinClasses("hx-person", props.classes?.root, props.class)}>
      <span class={joinClasses("hx-avatar", `hx-avatar--${props.person.tone}`, props.classes?.avatar)} aria-hidden="true">{props.person.initials}</span>
      <span class={joinClasses("hx-person__copy", props.classes?.copy)}>
        <strong class={props.classes?.name}>{props.person.name}</strong>
        <span class={props.classes?.description}>{props.person.description}</span>
      </span>
    </div>
  );
}
