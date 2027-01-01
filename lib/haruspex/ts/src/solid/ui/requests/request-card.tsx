import { For, Show, useContext, type JSX } from "solid-js";
import type { FriendRequestAction, FriendRequestView } from "../../../panel/view-models/friend-requests.js";
import { joinClasses } from "../join-classes.js";
import { PersonRow, type PersonRowClasses } from "../people/person-row.jsx";
import { PersonProfiles } from "../people/person-profile-ref.jsx";
import { Badge, Inline } from "../primitives/index.js";
import { StatusBadge, type StatusBadgeClasses } from "../people/status-badge.jsx";
import { useDateFormatter, useT } from "../i18n/context.jsx";

export interface RequestCardClasses {
  root?: string;
  header?: string;
  person?: PersonRowClasses;
  status?: StatusBadgeClasses;
  introduction?: string;
  mutualFriends?: string;
  actions?: string;
  action?: string;
}

export interface RequestCardProps {
  request: FriendRequestView;
  actions?: readonly FriendRequestAction[];
  onAction?(action: FriendRequestAction, requestId: string): void;
  profileRef?: boolean;
  class?: string;
  classes?: RequestCardClasses;
}

/** the header's end: an optional status, then when the entry came in. */
export function RequestCardSide(props: { at?: number; status?: JSX.Element }) {
  const date = useDateFormatter();
  return <Show when={props.status || props.at !== undefined}>
    <span class="hx-request-card__side">
      {props.status}
      <Show when={props.at}>{at => <time dateTime={new Date(at()).toISOString()}>{date(at())}</time>}</Show>
    </span>
  </Show>;
}

// the most destructive first (it sits at the start of the row), accept last at the end.
const actions: readonly FriendRequestAction[] = ["block", "decline", "ignore", "accept"]; // needs: peer.ignoreRequest

const MUTUAL_NAMES_SHOWN = 3;

/** "also knows" with up to three of the user's own names for their friends, then how many more. */
export function MutualFriends(props: { names: readonly string[]; class?: string }) {
  const t = useT();
  const more = () => props.names.length - MUTUAL_NAMES_SHOWN;
  return <p class={joinClasses("hx-request-card__detail", props.class)}>
    {t("requests-card-mutual-friends", { names: props.names.slice(0, MUTUAL_NAMES_SHOWN).join(", ") })}
    <Show when={more() > 0}>{" "}{t("requests-card-mutual-more", { count: more() })}</Show>
  </p>;
}

export function RequestCard(props: RequestCardProps) {
  const t = useT();
  const profiles = useContext(PersonProfiles);
  const status = () => props.request.status === "queued offline" ? "queued-offline" : props.request.status;
  const mutualFriends = () => props.request.direction === "incoming" ? props.request.mutualFriends : undefined;
  const relayed = () => props.request.direction === "incoming" ? props.request.relayed : undefined;
  const sharedApps = () => props.request.direction === "incoming" ? props.request.sharedApps : undefined;
  return (
    <article class={joinClasses("hx-request-card", props.classes?.root, props.class)} aria-label={t(`requests-card-${props.request.direction}`, { name: props.request.person.name })}>
      <header class={joinClasses("hx-request-card__header", props.classes?.header)}>
        <PersonRow person={props.request.person} classes={props.classes?.person} profileRef={props.profileRef ?? Boolean(profiles)} />
        <RequestCardSide at={props.request.direction === "incoming" ? props.request.receivedAt : props.request.sentAt}
          status={<StatusBadge text={t(`requests-status-${status()}`)} classes={props.classes?.status} />} />
      </header>
      <div class="hx-request-card__context" role="note" aria-label={t("requests-card-context")}>
        <Show when={props.request.introduction}>
          <blockquote class={joinClasses("hx-quote", props.classes?.introduction)}>{props.request.introduction}</blockquote>
        </Show>
        <Show when={relayed() !== undefined}>
          <p class="hx-request-card__detail">{t(relayed() ? "requests-card-arrived-relay" : "requests-card-arrived-direct")}</p>
        </Show>
        <Show when={mutualFriends()?.length ? mutualFriends() : undefined}>
          {names => <MutualFriends names={names()} class={props.classes?.mutualFriends} />}
        </Show>
        <Show when={sharedApps()}>{shared => <Inline gap="xs">
          <span>{t("requests-card-apps-unverified")}</span>
          <For each={shared().apps}>{app => <Badge>{app.name}</Badge>}</For>
          <Show when={shared().moreCount}>{count => <Badge>{t("requests-card-apps-more", { count: count() })}</Badge>}</Show>
        </Inline>}</Show>
      </div>
      <Show when={props.request.direction === "incoming" && props.request.status === "pending"}>
        <div class={joinClasses("hx-actions", props.classes?.actions)}>
          <For each={actions.filter(action => (props.actions ?? actions).includes(action))}>{action => (
            <button
              type="button"
              class={joinClasses("hx-button", action === "accept" ? "hx-button--primary" : action === "ignore" ? undefined : "hx-button--secondary", props.classes?.action)}
              // ignore is the quiet choice, the same ghost button as on an app's access requests.
              data-hxp={action === "ignore" ? "button" : undefined} data-variant={action === "ignore" ? "ghost" : undefined}
              disabled={!props.onAction}
              onClick={() => props.onAction?.(action, props.request.id)}
            >{t(`requests-action-${action}`)}</button>
          )}</For>
        </div>
      </Show>
    </article>
  );
}
