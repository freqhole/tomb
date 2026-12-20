import { joinClasses } from "../join-classes.js";
import { PersonRow, type PersonRowClasses, type PersonRowProps } from "./person-row.jsx";

export interface ProfileCardClasses {
  root?: string;
  eyebrow?: string;
  personRow?: PersonRowClasses;
}

export interface ProfileCardProps extends Omit<PersonRowProps, "classes"> {
  class?: string;
  classes?: ProfileCardClasses;
}

export function ProfileCard(props: ProfileCardProps) {
  return (
    <div class={joinClasses("hx-profile", props.classes?.root, props.class)}>
      <p class={joinClasses("hx-eyebrow", props.classes?.eyebrow)}>shared with you</p>
      <PersonRow person={props.person} classes={props.classes?.personRow} />
    </div>
  );
}
