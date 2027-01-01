import { createMemo, createSignal, Show, type Component, type JSX } from "solid-js";
import { Portal } from "solid-js/web";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { FriendListViewModel, FriendView } from "../../../panel/view-models/friend-list.js";
import type { OutgoingFriendRequestView } from "../../../panel/view-models/friend-requests.js";
import { AppRow, type AppRowView } from "../apps/app-row.jsx";
import { GroupRow, matchingGroups, type PanelGroup } from "../groups/group-row.jsx";
import { useDateFormatter, useT } from "../i18n/context.jsx";
import { DEFAULT_LIST_CHUNK, memorySource } from "../list/source.js";
import { VirtualList } from "../list/virtual-list.jsx";
import { AccordionSection } from "../patterns/accordion-section/index.jsx";
import type { MenuAction } from "../patterns/menu/index.jsx";
import { PillBar } from "../patterns/pill-bar/index.jsx";
import { Row } from "../patterns/row/index.jsx";
import { SearchField } from "../patterns/search-field/index.jsx";
import { PersonProfileRef } from "../people/person-profile-ref.jsx";
import { statusLineText } from "../presentation/presentation-card.jsx";
import { Icon } from "../primitives/index.js";
import { EmptyState } from "../shared/empty-state.jsx";
import { activateRow } from "../patterns/row/activate-row.js";
import { joinClasses } from "../join-classes.js";
import { FriendRowChips } from "./friend-row.jsx";
import { newestActivity, type PeopleRowPresentation } from "./people-rows.js";

export interface FriendListProps {
  model: FriendListViewModel;
  ariaLabel?: string;
  /** a row click activates the friend. */
  onOpen?(personId: string): void;
  selectedId?: string;
  /** names of the groups shared with a friend, shown as chips on the row. */
  groupsOf?(personId: string): readonly string[] | undefined;
  class?: string;
}

type Item =
  | { kind: "section"; id: string; label: string; count: number; expanded: boolean }
  | { kind: "friend"; friend: FriendView; tag?: string }
  | { kind: "pending"; request: OutgoingFriendRequestView }
  | { kind: "waiting"; person: PersonView }
  | { kind: "group"; entry: PanelGroup }
  | { kind: "app"; app: AppRowView };

const live = (friend: FriendView) => friend.presence === "online" || friend.presence === "nearby";
const displayName = (friend: FriendView) => friend.alias || friend.person.name;
const alphabetical = (a: string, b: string) => a.localeCompare(b) || (a < b ? -1 : Number(a > b));
const tagId = (tag: string) => `tag:${tag}`;

export interface FriendsMixedProps extends FriendListProps {
  /** externally searched, flat friend rows without the panel's filter controls, unless `onQueryChange` is set. */
  query?: string;
  /** keeps the sectioned list and its controls, with the search value owned by the caller. */
  onQueryChange?: (query: string) => void;
  searchLabel?: string;
  /** renders the search, primary action and filters in this element instead of above the rows. */
  toolsHost?: HTMLElement;
  groupList?: readonly PanelGroup[];
  selectedGroupId?: string;
  onOpenGroup?: (id: string) => void;
  /** apps listed in their own section of the same list. */
  appList?: readonly AppRowView[];
  selectedAppId?: string;
  onOpenApp?: (app: AppRowView) => void;
  /** sent requests not answered yet, listed in their own section until they become friends. */
  pending?: readonly OutgoingFriendRequestView[];
  selectedPendingId?: string;
  onOpenPending?: (id: string) => void;
  /** restored friends still waiting to confirm, in their own section; a row opens like a friend's (`onOpen`). */
  waiting?: readonly PersonView[];
  groupUnavailable?: string;
  onOpenProfile?: (id: string) => void;
  friendMenu?: (friend: FriendView) => readonly MenuAction[];
  groupMenu?: (group: PanelGroup) => readonly MenuAction[];
  presentation?: PeopleRowPresentation;
  statusOf?: (friend: FriendView) => string | undefined;
  appsOf?: (friend: FriendView) => readonly string[] | undefined;
  timeOf?: (friend: FriendView) => JSX.Element;
  /** the last message with a friend, shown on the row in place of the status. */
  previewOf?: (friend: FriendView) => string | undefined;
  unreadOf?: (friend: FriendView) => JSX.Element;
  // the tab's primary action, shown beside the search field.
  searchAction?: JSX.Element;
  showSearchWhenEmpty?: boolean;
  // shown in the empty state instead of the search row when there are no friends or groups yet.
  emptyAction?: JSX.Element;
}

export function FriendsMixed(props: FriendsMixedProps) {
  const t = useT();
  const date = useDateFormatter();
  const [query, setQuery] = createSignal("");
  const [pills, setPills] = createSignal<string[]>(["groups", "apps"]);
  const [expanded, setExpanded] = createSignal<ReadonlyMap<string, boolean>>(new Map());
  const friends = createMemo(() => {
    const unique = new Map<string, FriendView>();
    for (const { friends } of props.model.groups) for (const friend of friends) {
      if (!unique.has(friend.person.id)) unique.set(friend.person.id, friend);
    }
    const activity = (friend: FriendView) => props.presentation?.activity("direct", friend.person.id);
    return [...unique.values()].sort((a, b) => newestActivity(activity(a), activity(b)) ||
      alphabetical(displayName(a), displayName(b)));
  });
  const tags = createMemo(() => [...new Set(friends().flatMap(friend => friend.tags ?? []))].sort(alphabetical));
  const options = createMemo(() => [
    ...tags().map(tag => ({ id: tagId(tag), label: tag })),
    ...(props.groupList?.length ? [{ id: "groups", label: t("groups-list") }] : []),
    ...(props.appList?.length ? [{ id: "apps", label: t("directory-apps") }] : []),
  ]);
  const needle = () => (props.query ?? query()).trim().toLocaleLowerCase();
  const selected = createMemo(() => {
    const available = new Set(options().map(option => option.id));
    return new Set(pills().filter(id => available.has(id)));
  });
  const buckets = createMemo(() => {
    const byTag = new Map<string, Item[]>();
    const offline: Item[] = [];
    const untagged: Item[] = [];
    const filter = [...selected()].some(id => id.startsWith("tag:"));
    const search = needle();
    for (const friend of friends()) {
      if (search && ![friend.alias, friend.person.name].some(name => name?.toLocaleLowerCase().includes(search))) continue;
      const tag = friend.tags?.reduce<string | undefined>((first, current) =>
        (!filter || selected().has(tagId(current))) && (first === undefined || alphabetical(current, first) < 0) ? current : first, undefined);
      if (filter && tag === undefined) continue;
      const item: Item = { kind: "friend", friend, tag: live(friend) ? tag : undefined };
      if (!live(friend)) offline.push(item);
      else if (tag === undefined) untagged.push(item);
      else {
        const members = byTag.get(tag) ?? [];
        members.push(item);
        byTag.set(tag, members);
      }
    }
    return { byTag, untagged, offline };
  });
  const groups = createMemo(() => matchingGroups(props.groupList ?? [], needle(), props.presentation));
  const rows = createMemo<Item[]>(() => {
    if (props.query !== undefined && !props.onQueryChange) return friends()
      .filter(friend => !needle() || [friend.alias, friend.person.name].some(name => name?.toLocaleLowerCase().includes(needle())))
      .map(friend => ({ kind: "friend", friend }));
    const result: Item[] = [];
    const section = (id: string, label: string, items: Item[], defaultOpen = true) => {
      if (!items.length) return;
      const open = expanded().get(id) ?? defaultOpen;
      result.push({ kind: "section", id, label, count: items.length, expanded: open });
      if (open) for (const item of items) result.push(item);
    };
    const { byTag, untagged, offline } = buckets();
    for (const tag of tags()) section(tagId(tag), tag, byTag.get(tag) ?? []);
    section("untagged", t("panel-untagged"), untagged);
    if (![...selected()].some(id => id.startsWith("tag:"))) section("pending", t("friends-list-pending"), (props.pending ?? [])
      .filter(request => !needle() || request.person.name.toLocaleLowerCase().includes(needle()))
      .map(request => ({ kind: "pending", request })));
    if (![...selected()].some(id => id.startsWith("tag:"))) section("waiting", t("friends-list-waiting"), (props.waiting ?? [])
      .filter(person => !needle() || person.name.toLocaleLowerCase().includes(needle()))
      .map(person => ({ kind: "waiting", person })));
    if (selected().has("groups")) section("groups", t("groups-list"), groups().map(entry => ({ kind: "group", entry })));
    section("offline", t("friends-list-offline"), offline, Boolean(needle()));
    if (selected().has("apps")) section("apps", t("directory-apps"), (props.appList ?? [])
      .filter(app => !needle() || app.app.toLocaleLowerCase().includes(needle())).map(app => ({ kind: "app", app })));
    return result;
  });
  const label = () => props.ariaLabel ?? t("friends-list-title");
  const empty = () => friends().length === 0 && !props.groupList?.length && !props.pending?.length && !props.waiting?.length;
  const source = memorySource(rows);
  const tools = () => <div class="hx-friend-list__tools">
    <SearchField value={props.onQueryChange ? props.query ?? "" : query()} onValueChange={props.onQueryChange ?? setQuery}
      label={props.searchLabel ?? t("friends-list-search")} action={props.searchAction} />
    <Show when={options().length}>
      <PillBar label={t("friends-list-filters")} options={options()} selected={pills()} onSelectionChange={setPills} multiple />
    </Show>
  </div>;

  return <section class={joinClasses("hx-friend-list", props.class)} aria-label={label()}>
    <Show when={(props.showSearchWhenEmpty ?? Boolean(props.onQueryChange)) ||
      (!empty() && (props.onQueryChange || props.query === undefined))}>
      <Show when={props.toolsHost} fallback={tools()}>{host => <Portal mount={host()}>{tools()}</Portal>}</Show>
    </Show>
    <div onKeyDown={activateRow}>
      <VirtualList source={source} label={label()} estimateSize={52} windowFrom={DEFAULT_LIST_CHUNK}
        key={item => item.kind === "friend" ? `friend:${item.friend.person.id}`
          : item.kind === "pending" ? `pending:${item.request.id}`
          : item.kind === "waiting" ? `waiting:${item.person.id}`
          : item.kind === "group" ? `group:${item.entry.group.id}`
          : item.kind === "app" ? `app:${item.app.id ?? item.app.app}` : `section:${item.id}`}
        empty={<EmptyState title={t(empty() ? "friends-list-empty" : "friends-list-no-match")}
          detail={empty() ? t("friends-list-empty-detail") : undefined} action={empty() ? props.emptyAction : undefined} />}>
        {row => <Show when={row()} keyed>{item => {
          if (item.kind === "section") return <AccordionSection title={item.label} count={item.count} maxCount={item.count}
            countLabel={t("list-count", { count: item.count })} headingLevel={3} tabIndex={-1} expanded={item.expanded}
            onExpandedChange={value => setExpanded(previous => new Map(previous).set(item.id, value))} />;
          if (item.kind === "group") return <GroupRow {...item.entry}
            selected={props.selectedGroupId === item.entry.group.id} onOpen={id => props.onOpenGroup?.(id)}
            unavailable={props.groupUnavailable}
            menu={props.groupMenu?.(item.entry)}
            metadata={props.presentation?.metadata("group", item.entry.group.id)} />;
          if (item.kind === "app") return <AppRow app={item.app} selected={props.selectedAppId === (item.app.id ?? item.app.app)}
            onOpen={props.onOpenApp ? () => props.onOpenApp?.(item.app) : undefined} />;
          if (item.kind === "pending") {
            const { request } = item;
            return <Row class="hx-people-row hx-people-row--pending" tabIndex={-1} selected={props.selectedPendingId === request.id}
              actions={{ primary: () => props.onOpenPending?.(request.id) }}
              leading={<PersonProfileRef person={request.person} avatarOnly avatarClass="hx-people-row__avatar" />}
              title={<span class="hx-people-row__name"><strong>{request.person.name}</strong></span>}
              subtitle={t(`friends-pending-${request.delivery ?? "sent"}`)}
              trailing={<span class="hx-people-row__trail"><Icon name="chevron-right" /></span>} />;
          }
          if (item.kind === "waiting") {
            const { person } = item;
            return <Row class="hx-people-row hx-people-row--pending" tabIndex={-1} selected={props.selectedId === person.id}
              actions={{ primary: () => props.onOpen?.(person.id) }}
              leading={<PersonProfileRef person={person} avatarOnly avatarClass="hx-people-row__avatar" />}
              title={<span class="hx-people-row__name"><strong>{person.name}</strong></span>}
              subtitle={t("friends-waiting-confirm")}
              trailing={<span class="hx-people-row__trail"><Icon name="chevron-right" /></span>} />;
          }
          const { friend, tag } = item;
          const { person, presence } = friend;
          const open = () => props.onOpen?.(person.id);
          const metadata = createMemo(() => props.presentation?.metadata("direct", person.id));
          const preview = () => metadata()?.preview || props.previewOf?.(friend);
          const shared = () => props.groupsOf?.(person.id);
          const apps = Object.keys(person.ext ?? {});
          const lastSeen = () => {
            if (live(friend)) return undefined;
            const time = (friend.lastSeenAt !== undefined ? date(friend.lastSeenAt) : "") || friend.lastSeen;
            return time ? t("friends-list-last-seen", { time }) : undefined;
          };
          const summary = () => props.statusOf?.(friend) || statusLineText(person) || person.description ||
            (presence === "online" && friend.onlineOn ? t("friends-online-on", { device: friend.onlineOn }) : undefined);
          return <Row class="hx-people-row hx-people-row--friend" tabIndex={-1} selected={props.selectedId === person.id}
            actions={{ primary: open, menu: props.friendMenu?.(friend) }}
            leading={<PersonProfileRef person={person} name={friend.alias ? `${person.name} (${friend.alias})` : person.name} avatarOnly
              onOpenPerson={props.onOpenProfile || props.onOpen ? () => (props.onOpenProfile ?? props.onOpen)?.(person.id) : undefined}
              presence={presence} avatarClass="hx-people-row__avatar" groups={shared()} apps={props.appsOf?.(friend)} />}
            title={<>
              <span class="hx-people-row__name"><strong>{person.name}</strong>{" "}
                <Show when={friend.alias}>{alias => <em class="hx-friend-row__alias">({alias()})</em>}</Show></span>
              <span class="hx-avatar-status__text">{t(`people-presence-${presence}`)}</span>
            </>}
            subtitle={preview() || summary()} meta={metadata()?.time ?? props.timeOf?.(friend) ?? lastSeen()}
            detail={<>
              <Show when={preview() && person.status}>{statusLineText(person)}</Show>
              <FriendRowChips tags={friend.tags?.filter(label => label !== tag)}
                groups={shared()?.filter(name => name !== tag)} apps={apps} />
            </>}
            trailing={<span class="hx-people-row__trail">
              {metadata()?.badge ?? props.unreadOf?.(friend)}<Icon name="chevron-right" />
            </span>} />;
        }}</Show>}
      </VirtualList>
    </div>
  </section>;
}

export const FriendList: Component<FriendListProps> = FriendsMixed;
