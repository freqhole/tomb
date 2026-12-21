import type { JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";

export interface FriendTagSectionClasses {
  root?: string;
  summary?: string;
  heading?: string;
  count?: string;
  body?: string;
}

export interface FriendTagSectionProps {
  heading: string;
  count: number;
  open: boolean;
  onToggle: (open: boolean) => void;
  tone?: "default" | "hub";
  children?: JSX.Element;
  class?: string;
  classes?: FriendTagSectionClasses;
}

export function FriendTagSection(props: FriendTagSectionProps) {
  return (
    <details
      class={joinClasses("hx-friend-tag-section", props.classes?.root, props.class)}
      data-tone={props.tone ?? "default"}
      open={props.open}
      onToggle={event => {
        if (event.currentTarget.open !== props.open) props.onToggle(event.currentTarget.open);
      }}
    >
      <summary class={joinClasses("hx-friend-tag-section__summary", props.classes?.summary)}>
        <span class={joinClasses("hx-friend-tag-section__heading", props.classes?.heading)}>{props.heading}</span>
        <span class={joinClasses("hx-friend-tag-section__count", props.classes?.count)}>({props.count})</span>
      </summary>
      <div class={joinClasses("hx-friend-tag-section__body", props.classes?.body)}>{props.children}</div>
    </details>
  );
}
