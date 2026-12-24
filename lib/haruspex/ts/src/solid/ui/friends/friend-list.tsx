import { createMemo, createSignal, Show } from "solid-js";
import type { FriendListViewModel, FriendView } from "../../../panel/view-models/friend-list.js";
import { joinClasses } from "../join-classes.js";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { memorySource } from "../list/source.js";
import { VirtualList } from "../list/virtual-list.jsx";
import { CollapsibleSection } from "../list-tools/collapsible-section.jsx";
import { FilterChips } from "../list-tools/filter-chips.jsx";
import { ListSearch } from "../list-tools/list-search.jsx";
import { EmptyState } from "../shared/empty-state.jsx";
import { FriendRow } from "./friend-row.jsx";

export interface FriendListProps {
  model: FriendListViewModel;
  ariaLabel?: string;
  /** a row click opens the friend's detail, where the actions live. */
  onOpen?(personId: string): void;
  selectedId?: string;
  /** names of the groups shared with a friend, shown as chips on the row. */
  groupsOf?(personId: string): readonly string[] | undefined;
  class?: string;
}

type Row =
  | { kind: "section"; id: string; heading: string; count: number; open: boolean }
  | { kind: "friend"; friend: FriendView; tags: readonly string[] };

const live = (friend: FriendView) => friend.presence === "online" || friend.presence === "nearby";
const displayName = (friend: FriendView) => friend.alias || friend.person.name;
const byName = (a: FriendView, b: FriendView) => displayName(a).localeCompare(displayName(b));
const byPresenceThenName = (a: FriendView, b: FriendView) => Number(live(b)) - Number(live(a)) || byName(a, b);
const sortedTags = (friend: FriendView) => [...new Set(friend.tags ?? [])].sort((a, b) => a.localeCompare(b));

/** each friend once: online first, the rest under one "offline" section; search, tag chips and an optional tag grouping. */
export function FriendList(props: FriendListProps) {
  const t = useT();
  const formatDate = useDateFormatter();
  const [query, setQuery] = createSignal("");
  const [tagFilter, setTagFilter] = createSignal<string[]>([]);
  const [groupByTag, setGroupByTag] = createSignal(false);
  // section open state lives here, in memory only; undefined means the section's default.
  const [open, setOpen] = createSignal<Record<string, boolean>>({});

  const friends = createMemo(() => {
    const seen = new Map<string, FriendView>();
    for (const group of props.model.groups) for (const friend of group.friends) {
      if (!seen.has(friend.person.id)) seen.set(friend.person.id, friend);
    }
    return [...seen.values()];
  });
  const allTags = createMemo(() => [...new Set(friends().flatMap(sortedTags))].sort((a, b) => a.localeCompare(b)));
  const filtering = () => query().trim() !== "" || tagFilter().length > 0;
  const matches = createMemo(() => {
    const needle = query().trim().toLocaleLowerCase();
    const tags = tagFilter();
    return friends().filter(friend =>
      (!needle || [friend.alias, friend.person.name].some(name => name?.toLocaleLowerCase().includes(needle)))
      && (tags.length === 0 || tags.some(tag => friend.tags?.includes(tag))));
  });

  const section = (id: string, heading: string, members: FriendView[], defaultOpen: boolean, rowTags: (friend: FriendView) => readonly string[]): Row[] => {
    if (members.length === 0) return [];
    const isOpen = open()[id] ?? defaultOpen;
    return [
      { kind: "section", id, heading, count: members.length, open: isOpen },
      ...(isOpen ? members.map(friend => ({ kind: "friend" as const, friend, tags: rowTags(friend) })) : []),
    ];
  };
  const rows = createMemo<Row[]>(() => {
    const list = matches();
    if (groupByTag()) {
      const sections = new Map<string, FriendView[]>();
      for (const friend of list) {
        const first = sortedTags(friend)[0] ?? "";
        sections.set(first, [...sections.get(first) ?? [], friend]);
      }
      const names = [...sections.keys()].filter(Boolean).sort((a, b) => a.localeCompare(b));
      return [...names, ""].flatMap(name => section(`tag:${name}`, name || t("panel-untagged"),
        (sections.get(name) ?? []).sort(byPresenceThenName), true, friend => sortedTags(friend).slice(1)));
    }
    const online = list.filter(live).sort(byName);
    const offline = list.filter(friend => !live(friend)).sort(byName);
    return [
      ...online.map(friend => ({ kind: "friend" as const, friend, tags: sortedTags(friend) })),
      ...section("offline", t("friends-list-offline"), offline, filtering() || online.length === 0, sortedTags),
    ];
  });
  const source = memorySource(rows);

  const lastSeen = (friend: FriendView) => {
    if (live(friend)) return undefined;
    const time = (friend.lastSeenAt !== undefined ? formatDate(friend.lastSeenAt) : "") || friend.lastSeen;
    return time ? t("friends-list-last-seen", { time }) : undefined;
  };
  // the kit moves focus between rows; enter and space press the focused row's control.
  const activate = (event: KeyboardEvent) => {
    const row = event.target as HTMLElement;
    if ((event.key !== "Enter" && event.key !== " ") || !row.hasAttribute("data-index")) return;
    event.preventDefault();
    row.querySelector("button")?.click();
  };

  return (
    <section class={joinClasses("hx-friend-list", props.class)} aria-label={props.ariaLabel ?? t("friends-list-title")}>
      <Show when={friends().length > 0} fallback={<EmptyState title={t("friends-list-empty")} detail={t("friends-list-empty-detail")} />}>
        <div class="hx-friend-list__tools">
          <ListSearch value={query()} onInput={setQuery} label={t("friends-list-search")} />
          <Show when={allTags().length > 0}>
            <div class="hx-friend-list__filters">
              <FilterChips label={t("friends-list-tag-filter")} multiple selected={tagFilter()} onChange={setTagFilter}
                options={allTags().map(tag => ({ value: tag, label: tag, count: friends().filter(friend => friend.tags?.includes(tag)).length }))} />
              <button type="button" class="hx-filter-chips__chip hx-friend-list__group-toggle" aria-pressed={groupByTag()}
                onClick={() => setGroupByTag(value => !value)}>{t("friends-list-group-by-tag")}</button>
            </div>
          </Show>
        </div>
        <div onKeyDown={activate}>
          <VirtualList
            source={source}
            key={row => row.kind === "section" ? `section:${row.id}` : row.friend.person.id}
            label={props.ariaLabel ?? t("friends-list-title")}
            estimateSize={52}
            empty={<EmptyState title={t("friends-list-no-match")} />}
          >
            {row => {
              const current = row();
              return current.kind === "section"
                ? <CollapsibleSection heading={current.heading} count={current.count} open={current.open} tabIndex={-1}
                    onToggle={value => setOpen(state => ({ ...state, [current.id]: value }))} />
                : <FriendRow person={current.friend.person} presence={current.friend.presence} alias={current.friend.alias}
                    onlineOn={current.friend.onlineOn} lastSeen={lastSeen(current.friend)} tags={current.tags}
                    groups={props.groupsOf?.(current.friend.person.id)} apps={Object.keys(current.friend.person.ext ?? {})}
                    selected={props.selectedId === current.friend.person.id} tabIndex={-1}
                    onSelect={personId => props.onOpen?.(personId)} />;
            }}
          </VirtualList>
        </div>
      </Show>
    </section>
  );
}
