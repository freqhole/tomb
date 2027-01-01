import { createMemo, createSignal, For, Show, splitProps, useContext, type JSX } from "solid-js";
import type { FriendView } from "../../../panel/view-models/friend-list.js";
import { useT } from "../i18n/context.jsx";
import { Row } from "../patterns/row/index.jsx";
import { SearchField } from "../patterns/search-field/index.jsx";
import { Button } from "../primitives/index.js";
import { PersonProfileRef, PersonProfiles } from "./person-profile-ref.jsx";

export interface FriendPickerProps extends Omit<JSX.HTMLAttributes<HTMLElement>, "class" | "children"> {
  /** friends who can receive the invite; the caller filters out anyone who already has access. */
  friends: readonly FriendView[];
  busy?: boolean;
  onPick: (friend: FriendView) => void;
  /** offers a cancel button; leave it out where the surrounding screen already has a way out. */
  onCancel?: () => void;
}

/** a "choose a friend to invite" list: one row per friend with a send button, and cancel when asked for. */
export function FriendPicker(props: FriendPickerProps) {
  const t = useT();
  const profiles = useContext(PersonProfiles);
  const [local, rest] = splitProps(props, ["friends", "busy", "onPick", "onCancel"]);
  const [query, setQuery] = createSignal("");
  // a short list is quicker to scan than to search.
  const searchable = () => local.friends.length > 3;
  const shown = createMemo(() => {
    const needle = searchable() ? query().trim().toLocaleLowerCase() : "";
    return needle ? local.friends.filter(friend => [friend.person.name, friend.alias ?? ""]
      .some(text => text.toLocaleLowerCase().includes(needle))) : local.friends;
  });
  return (
    <section {...rest} class="hx-friend-picker" aria-label={t("friend-picker-title")}>
      <h3 class="hx-friend-picker__title">{t("friend-picker-title")}</h3>
      <Show when={searchable()}>
        <SearchField label={t("friend-picker-search")} value={query()} onValueChange={setQuery} />
      </Show>
      <ul class="hx-friend-picker__list">
        <For each={shown()} fallback={<li class="hx-friend-picker__empty">{t(local.friends.length ? "friend-picker-no-match" : "friend-picker-none")}</li>}>{friend => {
          const name = () => friend.alias ? `${friend.person.name} (${friend.alias})` : friend.person.name;
          const pick = () => local.onPick(friend);
          return <li class="hx-friend-picker__item">
            <Row class="hx-people-row" label={profiles?.friend(friend.person.id) ? t("friends-open-details-for", { name: name() }) : name()}
              leading={<PersonProfileRef person={friend.person} name={name()} avatarOnly presence={friend.presence}
                avatarClass="hx-people-row__avatar" />}
              title={<strong class="hx-people-row__name">{name()}</strong>}
              subtitle={friend.person.bio || friend.person.description}
              actions={{ primary: () => profiles?.friend(friend.person.id) ? profiles.open(friend.person.id) : pick() }}
              trailing={<Button variant="primary" class="hx-friend-picker__send" disabled={local.busy}
                onClick={pick}>{t("groups-send-invite")}</Button>} />
          </li>;
        }}</For>
      </ul>
      <Show when={local.onCancel}>{cancel => <Button variant="secondary" onClick={() => cancel()()}>{t("friend-picker-cancel")}</Button>}</Show>
    </section>
  );
}
