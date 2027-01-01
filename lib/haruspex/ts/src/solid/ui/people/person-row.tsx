import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { joinClasses } from "../join-classes.js";
import { HxPresentationCard, type AvatarPresence } from "../presentation/index.js";
import { PersonProfileRef } from "./person-profile-ref.jsx";

export interface PersonRowClasses {
  root?: string;
  avatar?: string;
  copy?: string;
  name?: string;
  description?: string;
}

export interface PersonRowProps {
  person: PersonView;
  /** shows the presence dot on the avatar. */
  presence?: AvatarPresence;
  profileRef?: boolean;
  class?: string;
  classes?: PersonRowClasses;
}

export function PersonRow(props: PersonRowProps) {
  if (props.profileRef) return <span class={joinClasses("hx-person", props.classes?.root, props.class)}>
    <PersonProfileRef person={props.person} presence={props.presence} avatarClass={props.classes?.avatar} showDetail
      label={<strong class={joinClasses("hx-person__name", props.classes?.name)}>{props.person.name}</strong>} />
  </span>;
  return <HxPresentationCard card={props.person} presence={props.presence} class={props.class} classes={props.classes} />;
}
