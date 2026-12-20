import { Show } from "solid-js";
import type { AddFriendTab, AddFriendViewModel, PersonView } from "../../../panel/view-models/add-friend.js";

function joinClasses(...values: Array<string | undefined>): string {
  return values.filter(Boolean).join(" ");
}

export interface PersonRowClasses {
  root?: string;
  avatar?: string;
  copy?: string;
  name?: string;
  description?: string;
}

export interface PersonRowProps {
  person: PersonView;
  class?: string;
  classes?: PersonRowClasses;
}

export function PersonRow(props: PersonRowProps) {
  return (
    <div class={joinClasses("hx-person", props.classes?.root, props.class)}>
      <span class={joinClasses("hx-avatar", `hx-avatar--${props.person.tone}`, props.classes?.avatar)} aria-hidden="true">{props.person.initials}</span>
      <span class={joinClasses("hx-person__copy", props.classes?.copy)}>
        <strong class={props.classes?.name}>{props.person.name}</strong>
        <span class={props.classes?.description}>{props.person.description}</span>
      </span>
    </div>
  );
}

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
}

export function AddFriendSheet(props: AddFriendSheetProps) {
  return (
    <section class={`hx-sheet ${props.classes?.root ?? ""}`} aria-label={props.ariaLabel ?? "add a friend"}>
      <header class={`hx-sheet__header ${props.classes?.header ?? ""}`}>
        <div>
          <p class="hx-eyebrow">make a connection</p>
          <h1>add a friend</h1>
          <p>find someone and choose what to say hello with.</p>
        </div>
      </header>
      <nav class={`hx-tabs ${props.classes?.tabs ?? ""}`} aria-label={props.navigationAriaLabel ?? "ways to add a friend"}>
        <button type="button" aria-pressed={props.model.tab === "link"} onClick={() => props.onTabChange?.("link")} disabled={!props.onTabChange}>link or qr</button>
        <button type="button" aria-pressed={props.model.tab === "nearby"} onClick={() => props.onTabChange?.("nearby")} disabled={!props.onTabChange}>nearby</button>
        <button type="button" aria-pressed={props.model.tab === "id"} onClick={() => props.onTabChange?.("id")} disabled={!props.onTabChange}>paste an id</button>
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
            <input value={props.model.peerId} onInput={event => props.onPeerIdChange?.(event.currentTarget.value)} placeholder="paste an id" disabled={!props.onPeerIdChange} />
          </label>
        </Show>
        <ProfileCard person={props.model.person} class={props.classes?.profile} />
        <label class="hx-label">
          introduction <span>optional</span>
          <textarea value={props.model.introduction} onInput={event => props.onIntroductionChange?.(event.currentTarget.value)} placeholder="say a little about yourself" disabled={!props.onIntroductionChange} />
        </label>
        <div class={`hx-sheet__status ${props.classes?.status ?? ""}`} role="status">
          <StatusBadge text={props.model.status} />
          <p>{props.model.detail}</p>
        </div>
        <div class={`hx-sheet__actions ${props.classes?.actions ?? ""}`}>
          <button type="button" class="hx-button hx-button--primary" disabled={!props.onSend} onClick={() => props.onSend?.()}>send request</button>
        </div>
        <p class="hx-capability">preview only: sending needs peer.addFriend.</p>
      </div>
    </section>
  );
}
