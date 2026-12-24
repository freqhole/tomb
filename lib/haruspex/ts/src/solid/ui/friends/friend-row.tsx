import { For, Show, createMemo, splitProps } from "solid-js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { FriendPresence, FriendView } from "../../../panel/view-models/friend-list.js";
import { joinClasses } from "../join-classes.js";
import { useT } from "../i18n/context.jsx";
import { HxPresentationCard } from "../presentation/index.js";

export interface FriendRowClasses {
  root?: string;
  avatar?: string;
  presence?: string;
  copy?: string;
  name?: string;
  alias?: string;
  description?: string;
  chips?: string;
  marker?: string;
  chevron?: string;
}

/** the details a row can show; each has its own place, so a new one never moves the others. */
export interface FriendRowDetails {
  /** the friend's status message; shown instead of the bio when present. */
  status?: string;
  /** an already formatted "last seen" label, shown when there is no status or bio. */
  lastSeen?: string;
  tags?: readonly string[];
  /** names of groups shared with this friend. */
  groups?: readonly string[];
  /** names of apps this friend uses. */
  apps?: readonly string[];
}

export interface FriendRowProps extends Pick<FriendView, "onlineOn">, FriendRowDetails {
  person: PersonView;
  presence: FriendPresence;
  alias?: string;
  marker?: "relayed" | "hub"; // needs: peer.relayMarker
  selected?: boolean;
  onSelect: (personId: string) => void;
  /** -1 when a list moves focus between rows itself. */
  tabIndex?: number;
  class?: string;
  classes?: FriendRowClasses;
}

type Chip = { kind: "tag" | "group" | "app"; label: string };

// rows show at most this many chips, and fewer as they get narrower (see friend-row.css).
const VISIBLE_CHIPS = 3;

export function FriendRow(props: FriendRowProps) {
  const t = useT();
  const secondary = () => props.status || props.person.bio || props.person.description || props.lastSeen
    || (props.presence === "online" && props.onlineOn ? t("friends-online-on", { device: props.onlineOn }) : "");
  const chips = createMemo<Chip[]>(() => [
    ...(props.tags ?? []).map(label => ({ kind: "tag" as const, label })),
    ...(props.groups ?? []).map(label => ({ kind: "group" as const, label })),
    ...(props.apps ?? []).map(label => ({ kind: "app" as const, label })),
  ]);
  const summary = () => [
    props.tags?.length ? t("friends-row-tags", { list: props.tags.join(", ") }) : "",
    props.groups?.length ? t("friends-row-groups", { list: props.groups.join(", ") }) : "",
    props.apps?.length ? t("friends-row-apps", { list: props.apps.join(", ") }) : "",
  ].filter(Boolean).join("; ");
  // "+n" for each width step: none, one and three chips shown.
  const more = (shown: number) => chips().length - shown;

  return (
    <button
      type="button"
      class={joinClasses("hx-friend-row", props.classes?.root, props.class)}
      title={t("friends-open-details-for", { name: props.alias || props.person.name })}
      aria-current={props.selected ? "true" : undefined}
      tabIndex={props.tabIndex}
      onClick={() => props.onSelect(props.person.id)}
    >
      <HxPresentationCard card={{ ...props.person, bio: secondary() }} presence={props.presence} class="hx-friend-row__card"
        classes={{ ...splitProps(props.classes ?? {}, ["root"])[1], bio: props.classes?.description }}
        nameSuffix={
          <Show when={props.alias}>
            <em class={joinClasses("hx-friend-row__alias", props.classes?.alias)}>({props.alias})</em>
          </Show>
        } />
      <Show when={chips().length > 0}>
        <span class={joinClasses("hx-friend-row__chips", props.classes?.chips)} aria-hidden="true">
          <For each={chips().slice(0, VISIBLE_CHIPS)}>{(chip, index) => (
            <span class="hx-friend-row__chip" data-kind={chip.kind} data-slot={index()}>{chip.label}</span>
          )}</For>
          <For each={[0, 1, VISIBLE_CHIPS].filter(shown => more(shown) > 0)}>{shown => (
            <span class="hx-friend-row__more" data-after={shown}>+{more(shown)}</span>
          )}</For>
        </span>
        <span class="hx-friend-row__summary">{summary()}</span>
      </Show>
      <Show when={props.marker}>
        {marker => <span class={joinClasses("hx-friend-row__marker", props.classes?.marker)} data-marker={marker()}>{t(`friends-row-${marker()}`)}</span>}
      </Show>
      <svg class={joinClasses("hx-friend-row__chevron", props.classes?.chevron)} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m9 6 6 6-6 6" />
      </svg>
    </button>
  );
}
