import type { JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";

export interface FriendGroupSectionClasses {
  root?: string;
  summary?: string;
  heading?: string;
  count?: string;
  body?: string;
}

export interface FriendGroupSectionProps {
  heading: string;
  count: number;
  open: boolean;
  onToggle: (open: boolean) => void;
  tone?: "default" | "hub";
  children?: JSX.Element;
  class?: string;
  classes?: FriendGroupSectionClasses;
}

export function FriendGroupSection(props: FriendGroupSectionProps) {
  return (
    <details
      class={joinClasses("hx-friend-group", props.classes?.root, props.class)}
      data-tone={props.tone ?? "default"}
      open={props.open}
      onToggle={event => {
        if (event.currentTarget.open !== props.open) props.onToggle(event.currentTarget.open);
      }}
    >
      <summary class={joinClasses("hx-friend-group__summary", props.classes?.summary)}>
        <span class={joinClasses("hx-friend-group__heading", props.classes?.heading)}>{props.heading}</span>
        <span class={joinClasses("hx-friend-group__count", props.classes?.count)}>({props.count})</span>
      </summary>
      <div class={joinClasses("hx-friend-group__body", props.classes?.body)}>{props.children}</div>
    </details>
  );
}
