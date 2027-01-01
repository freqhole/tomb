import { joinClasses } from "../join-classes.js";

export interface StatusBadgeClasses {
  root?: string;
}

export interface StatusBadgeProps {
  text: string;
  class?: string;
  classes?: StatusBadgeClasses;
}

export function StatusBadge(props: StatusBadgeProps) {
  return <span class={joinClasses("hx-status", props.classes?.root, props.class)}>{props.text}</span>;
}
