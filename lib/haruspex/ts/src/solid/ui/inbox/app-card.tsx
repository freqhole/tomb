import { For, Show, type JSX } from "solid-js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";

export type InboxAppCardAction = "accept" | "decline" | "dismiss";

// the rejecting action leads the row and accept always lands last, whatever order the host lists them in.
const actionOrder: Record<InboxAppCardAction, number> = { decline: 0, dismiss: 1, accept: 2 };

export interface InboxAppCardProps {
  id: string;
  app: string;
  title: string;
  detail?: string;
  children?: JSX.Element;
  /** actions must be supplied explicitly by the host; the card does not interpret app payloads. */
  actions?: readonly InboxAppCardAction[];
  onAction?(action: InboxAppCardAction, id: string): void;
  class?: string;
}

export function InboxAppCard(props: InboxAppCardProps) {
  const t = useT();
  return (
    <article class={joinClasses("hx-inbox-app-card", props.class)}>
      <header>
        <span class="hx-inbox-app-card__badge">{props.app}</span>
        <h3>{props.title}</h3>
      </header>
      {props.children}
      <Show when={props.detail}><p>{props.detail}</p></Show>
      <Show when={props.onAction && props.actions?.length}>
        <div class="hx-actions">
          <For each={[...props.actions ?? []].sort((a, b) => actionOrder[a] - actionOrder[b])}>{action => (
            <button
              type="button"
              class={joinClasses("hx-button", action === "accept" ? "hx-button--primary" : "hx-button--secondary")}
              onClick={() => props.onAction?.(action, props.id)}
            >{t(`inbox-action-${action}`)}</button>
          )}</For>
        </div>
      </Show>
    </article>
  );
}
