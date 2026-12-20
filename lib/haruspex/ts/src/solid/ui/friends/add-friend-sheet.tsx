import { For, Show } from "solid-js";
import type { AddFriendTab, AddFriendViewModel } from "../../../panel/view-models/add-friend.js";
import { PersonRow } from "../people/person-row.jsx";
import { ProfileCard } from "../people/profile-card.jsx";
import { StatusBadge } from "../people/status-badge.jsx";

export interface AddFriendSheetClasses {
  root?: string;
  header?: string;
  tabs?: string;
  content?: string;
  profile?: string;
  status?: string;
  actions?: string;
}

export interface AddFriendSheetProps {
  model: AddFriendViewModel;
  classes?: AddFriendSheetClasses;
  ariaLabel?: string;
  navigationAriaLabel?: string;
  onTabChange?(tab: AddFriendTab): void;
  onIntroductionChange?(value: string): void;
  onPeerIdChange?(value: string): void;
  onSend?(): void;
  onNextAction?(id: string): void;
}

export function AddFriendSheet(props: AddFriendSheetProps) {
  const pending = () => props.model.state === "pending";
  const showsFeedback = () => {
    const state = props.model.state;
    return state === "accepted" || state === "declined" || state === "expired" || state === "queued offline";
  };

  return (
    <section class={`hx-sheet ${props.classes?.root ?? ""}`} aria-label={props.ariaLabel ?? "add a friend"}>
      <header class={`hx-sheet__header ${props.classes?.header ?? ""}`}>
        <div>
          <p class="hx-eyebrow">make a connection</p>
          <h1>add a friend</h1>
          <Show when={!showsFeedback()}>
            <p>find someone and choose what to say hello with.</p>
          </Show>
        </div>
      </header>
      <Show when={!showsFeedback()} fallback={
        <div class={`hx-sheet__content hx-sheet__feedback ${props.classes?.content ?? ""}`}>
          <PersonRow person={props.model.person} class={props.classes?.profile} />
          <div class={`hx-sheet__status ${props.classes?.status ?? ""}`} role="status">
            <StatusBadge text={props.model.status} />
            <Show when={props.model.feedback?.time}>
              {time => <time dateTime={time().dateTime}>{time().label}</time>}
            </Show>
            <p>{props.model.detail}</p>
          </div>
          <Show when={props.model.feedback?.nextActions.length}>
            <div class={`hx-sheet__actions ${props.classes?.actions ?? ""}`}>
              <For each={props.model.feedback?.nextActions}>
                {action => (
                  <button type="button" class="hx-button hx-button--secondary" disabled={!props.onNextAction} onClick={() => props.onNextAction?.(action.id)}>
                    {action.label}
                  </button>
                )}
              </For>
            </div>
          </Show>
        </div>
      }>
        <nav class={`hx-tabs ${props.classes?.tabs ?? ""}`} aria-label={props.navigationAriaLabel ?? "ways to add a friend"}>
          <button type="button" aria-pressed={props.model.tab === "link"} onClick={() => props.onTabChange?.("link")} disabled={pending() || !props.onTabChange}>link or qr</button>
          <button type="button" aria-pressed={props.model.tab === "nearby"} onClick={() => props.onTabChange?.("nearby")} disabled={pending() || !props.onTabChange}>nearby</button>
          <button type="button" aria-pressed={props.model.tab === "id"} onClick={() => props.onTabChange?.("id")} disabled={pending() || !props.onTabChange}>paste an id</button>
        </nav>
        <div class={`hx-sheet__content ${props.classes?.content ?? ""}`}>
          <Show when={props.model.tab === "link"}>
            <p class="hx-hint">open a shared link or scan a qr code to see their profile.</p>
            <button type="button" class="hx-button hx-button--secondary" disabled>scan a qr code</button>
          </Show>
          <Show when={props.model.tab === "nearby"}>
            <p class="hx-hint">people who choose to be discoverable nearby will appear here.</p>
          </Show>
          <Show when={props.model.tab === "id"}>
            <label class="hx-label">
              their id
              <input value={props.model.peerId} onInput={event => !pending() && props.onPeerIdChange?.(event.currentTarget.value)} placeholder="paste an id" readOnly={pending()} disabled={!pending() && !props.onPeerIdChange} />
            </label>
          </Show>
          <ProfileCard person={props.model.person} class={props.classes?.profile} />
          <label class="hx-label">
            introduction <span>optional</span>
            <textarea value={props.model.introduction} onInput={event => !pending() && props.onIntroductionChange?.(event.currentTarget.value)} placeholder="say a little about yourself" readOnly={pending()} disabled={!pending() && !props.onIntroductionChange} />
          </label>
          <div class={`hx-sheet__status ${props.classes?.status ?? ""}`} role="status">
            <StatusBadge text={props.model.status} />
            <p>{props.model.detail}</p>
          </div>
          <div class={`hx-sheet__actions ${props.classes?.actions ?? ""}`}>
            <button type="button" class="hx-button hx-button--primary" disabled={pending() || !props.onSend} onClick={() => props.onSend?.()}>send request</button>
          </div>
          <p class="hx-capability">preview only: sending needs peer.addFriend.</p>
        </div>
      </Show>
    </section>
  );
}
