import { createUniqueId, Match, Show, Switch } from "solid-js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { joinClasses } from "../join-classes.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";

export type RequestItemStatus = "pending" | "sending" | "waiting" | "expired" | "failed" | "accepted" | "declined";

export type RequestItemAction = "accept" | "decline" | "resend" | "dismiss";

export interface RequestItemView {
  id: string;
  direction: "incoming" | "outgoing";
  title?: string;
  message?: string;
  tile: { initials: string; tone: PersonView["tone"] };
  person: PersonView;
  ageLabel: string;
  at: string;
  relayed?: boolean; // needs: peer.relayMarker
  // the view-model owns status, including deciding when an outgoing request has expired from age;
  // this component never derives it from `at`.
  status: RequestItemStatus;
}

export interface RequestItemClasses {
  root?: string;
  tile?: string;
  body?: string;
  title?: string;
  message?: string;
  meta?: string;
  avatar?: string;
  trailing?: string;
  status?: string;
  action?: string;
}

export interface RequestItemProps {
  item: RequestItemView;
  onAction: (action: RequestItemAction, id: string) => void;
  class?: string;
  classes?: RequestItemClasses;
}

export function RequestItem(props: RequestItemProps) {
  const t = useT();
  const date = useDateFormatter();
  const id = createUniqueId();
  const item = () => props.item;
  const outgoing = () => item().direction === "outgoing";
  const status = () => item().status;
  const actionClass = (variant: string) => joinClasses("hx-request-item__action", variant, props.classes?.action);
  const action = (name: RequestItemAction, variant: string) => (
    <button
      type="button"
      class={actionClass(variant)}
      aria-describedby={`${id}-title`}
      onClick={() => props.onAction(name, item().id)}
    >
      {t(`requests-action-${name}`)}
    </button>
  );
  const statusText = (tone: "muted" | "danger" | "success") => (
    <span class={joinClasses("hx-request-item__status", props.classes?.status)} data-tone={tone}>{t(`requests-status-${status()}`)}</span>
  );

  return (
    <div
      class={joinClasses("hx-request-item", props.classes?.root, props.class)}
      data-status={status()}
      data-direction={item().direction}
    >
      <span class={joinClasses("hx-request-item__tile", props.classes?.tile)} data-tone={item().tile.tone} aria-hidden="true">
        {item().tile.initials}
      </span>
      <div class={joinClasses("hx-request-item__body", props.classes?.body)}>
        <strong id={`${id}-title`} class={joinClasses("hx-request-item__title", props.classes?.title)}>{item().title ?? t("requests-item-title")}</strong>
        <Show when={item().message}>
          <p class={joinClasses("hx-request-item__message", props.classes?.message)}>{item().message}</p>
        </Show>
        <p class={joinClasses("hx-request-item__meta", props.classes?.meta)}>
          <span class={joinClasses("hx-avatar", `hx-avatar--${item().person.tone}`, "hx-request-item__avatar", props.classes?.avatar)} aria-hidden="true">
            {item().person.initials}
          </span>
          <span>{t(outgoing() ? "requests-item-to" : "requests-item-from", { name: item().person.name })}</span>
          <span aria-hidden="true">·</span>
          <time dateTime={item().at}>{date(item().at) || item().ageLabel}</time>
          {/* needs: peer.relayMarker */}
          <Show when={item().relayed}>
            <span aria-hidden="true">·</span>
            <span class="hx-request-item__relayed">{t("requests-item-relayed")}</span>
          </Show>
        </p>
      </div>
      <div class={joinClasses("hx-request-item__trailing", props.classes?.trailing)}>
        <Switch>
          <Match when={!outgoing() && status() === "pending"}>
            {action("accept", "hx-request-item__action--accept")}
            {action("decline", "hx-request-item__action--decline")}
          </Match>
          <Match when={status() === "sending" || status() === "waiting" || status() === "pending"}>
            {statusText("muted")}
          </Match>
          <Match when={status() === "expired" || status() === "failed"}>
            {statusText("danger")}
            {/* needs: peer.resendRequest */}
            <Show when={outgoing()}>{action("resend", "hx-request-item__action--neutral")}</Show>
            {action("dismiss", "hx-request-item__action--neutral")}
          </Match>
          <Match when={status() === "accepted" || status() === "declined"}>
            {statusText(status() === "accepted" ? "success" : "danger")}
            {action("dismiss", "hx-request-item__action--neutral")}
          </Match>
        </Switch>
      </div>
    </div>
  );
}
