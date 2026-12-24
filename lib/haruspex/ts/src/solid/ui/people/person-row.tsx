import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { HxPresentationCard, type AvatarPresence } from "../presentation/index.js";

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
  class?: string;
  classes?: PersonRowClasses;
}

export function PersonRow(props: PersonRowProps) {
  return <HxPresentationCard card={props.person} presence={props.presence} class={props.class} classes={props.classes} />;
}
