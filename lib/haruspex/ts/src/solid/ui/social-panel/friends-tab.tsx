import { createEffect, createMemo, createSignal, For, onMount, Show } from "solid-js";
import { parsePeerKey, type PeerKey } from "../../../identity/foundation/index.js";
import type { FriendAction, FriendListViewModel, FriendView } from "../../../panel/view-models/friend-list.js";
import { friendDetailView } from "../../../panel/view-models/friend-detail.js";
import type { PeerSnapshot } from "../../../peer/api.js";
import type { PeerGroups, PeerGroupsSnapshot } from "../../../peer/groups.js";
import { findApp, type AppDirectory, type AppView } from "../apps/app-directory.js";
import { AppDetail } from "../apps/app-detail.jsx";
import { AddFriendSheet } from "../friends/add-friend-sheet.jsx";
import type { FriendAppView } from "../friends/friend-detail.jsx";
import { FriendsMixed } from "../friends/friends-mixed.jsx";
import type { PeopleRows } from "../friends/people-rows.js";
import { PeerIdScanner } from "../friends/peer-id-scanner.jsx";
import { GroupPanel, type GroupPanelProps } from "../groups/group-panel.jsx";
import { useT } from "../i18n/context.jsx";
import { Menu, type MenuAction } from "../patterns/menu/index.jsx";
import { Screen } from "../patterns/screen/index.jsx";
import { sharedGroupNames } from "../people/person-profile-ref.jsx";
import { Button } from "../primitives/index.js";
import { LimitNotice } from "../shared/limit-notice.jsx";
import { FriendDetailPanel, type FriendDetailEntry } from "./friend-detail-panel.jsx";

export function FriendsTab(props: {
  model: FriendListViewModel;
  groups?: PeerGroupsSnapshot;
  limits?: PeerSnapshot["limits"];
  groupApi?: PeerGroups;
  selectedGroupId: () => string | undefined;
  onSelectedGroupChange: (id: string | undefined) => void;
  busy: boolean;
  addFriend: (key: PeerKey, introduction: string) => Promise<boolean>;
  manage?: (personId: string, action: FriendAction, value?: string) => Promise<boolean>;
  showUnavailable?: boolean;
  separateGroups?: boolean;
  rows?: PeopleRows;
  requestedProfile?: string;
  onProfileOpened?: () => void;
  appsOf?: (personId: string) => readonly FriendAppView[] | undefined;
  /** the apps the host knows; a profile's app rows open their detail. */
  appDirectory?: AppDirectory;
  self?: { id: string; name: string };
  // opens (or starts) the direct conversation with a friend when chat lives in its own tab.
  startConversation?: (personId: string) => void;
  groupChatUnavailable?: boolean;
  canOpenGroupChat?: (id: string) => boolean;
}) {
  const t = useT();
  const [peerId, setPeerId] = createSignal("");
  const [intro, setIntro] = createSignal("");
  const [invalid, setInvalid] = createSignal(false);
  const [form, setForm] = createSignal<"add" | "scan">();
  const [cameraSupported, setCameraSupported] = createSignal(false);
  const [opened, setOpened] = createSignal<string>();
  const [showing, setShowing] = createSignal(false);
  const [entry, setEntry] = createSignal<FriendDetailEntry>();
  const [inviteTarget, setInviteTarget] = createSignal<FriendView>();
  const [copied, setCopied] = createSignal(false);
  const [openApp, setOpenApp] = createSignal<FriendAppView>();
  const [lastApp, setLastApp] = createSignal<string>();
  const appKey = (app: FriendAppView) => app.id ?? app.app;
  // an app the host has no entry for still opens, showing what the profile told us.
  const appView = (): AppView | undefined => {
    const row = openApp();
    if (!row) return undefined;
    return findApp(props.appDirectory, appKey(row)) ?? findApp(props.appDirectory, row.app) ??
      { id: appKey(row), name: row.app, icon: row.icon, description: row.description, access: row.shared ? "member" : "none" };
  };
  let detailHost: HTMLDivElement | undefined;
  const closeApp = () => {
    const key = openApp() && appKey(openApp()!);
    setOpenApp(undefined);
    queueMicrotask(() => detailHost?.querySelector<HTMLElement>(`[data-app="${CSS.escape(key ?? "")}"] [data-row-trigger]`)?.focus());
  };
  const friends = createMemo(() => props.model.groups.flatMap(group => group.friends));
  const friendsFull = () => props.limits && props.limits.current.friends >= props.limits.effective.friends;
  const openFriend = () => showing() && friends().find(friend => friend.person.id === opened());
  const detail = (id: string) => props.limits && props.groups
    ? friendDetailView({ friends: props.model, groups: props.groups, limits: props.limits }, id) : undefined;
  const allTags = createMemo(() => [...new Set(friends().flatMap(friend => friend.tags ?? []))].sort((a, b) => a.localeCompare(b)));
  const sharedGroups = createMemo(() => sharedGroupNames(props.groups));
  let listHost: HTMLDivElement | undefined;
  const closeForm = () => {
    setForm(undefined);
    queueMicrotask(() => listHost?.querySelector<HTMLElement>("[data-search-action] button")?.focus());
  };
  const openForm = (next: "add" | "scan") => {
    setForm(next);
    queueMicrotask(() => listHost?.parentElement?.querySelector<HTMLElement>(next === "add"
      ? '[data-tour="friend-id"]' : '[data-screen-header] button')?.focus({ preventScroll: true }));
  };
  const back = () => {
    setShowing(false);
    setOpenApp(undefined);
    setLastApp(undefined);
    setInviteTarget(undefined);
    queueMicrotask(() => listHost?.querySelector('.hx-people-row--friend [aria-current="true"]')
      ?.closest<HTMLElement>('[role="listitem"]')?.focus());
  };
  const send = async () => {
    const key = parsePeerKey(peerId().trim());
    setInvalid(!key.ok);
    if (key.ok && await props.addFriend(key.peer_key, intro())) {
      setPeerId("");
      setIntro("");
      closeForm();
    }
  };
  onMount(() => setCameraSupported(typeof navigator.mediaDevices?.getUserMedia === "function"));

  const openProfile = (id: string, next: FriendDetailEntry = "profile") => {
    if (!props.manage) return;
    setEntry(next);
    setOpened(id);
    setShowing(true);
  };
  createEffect(() => {
    const id = props.requestedProfile;
    if (!id) return;
    openProfile(id);
    props.onProfileOpened?.();
  });
  const friendMenu = (friend: FriendView, groups?: Parameters<GroupPanelProps["children"]>[0]): MenuAction[] => {
    const id = friend.person.id;
    const start = props.rows ? () => openFriendRow(id) : props.startConversation && (() => props.startConversation?.(id));
    return [
      ...(start ? [{ id: "message", label: t("friends-menu-start-conversation"), onSelect: start }] : []),
      ...(props.manage ? [
        { id: "profile", label: t("friends-menu-profile"), onSelect: () => openProfile(id) },
        { id: "alias", label: t("chat-friend-alias"), disabled: props.busy, onSelect: () => openProfile(id, "alias") },
      ] : []),
      {
        id: "copy", label: t("friends-menu-copy"), disabled: !globalThis.navigator?.clipboard?.writeText,
        onSelect: () => {
          setCopied(false);
          void globalThis.navigator?.clipboard?.writeText(id).then(() => setCopied(true), () => setCopied(false));
        },
      },
      ...(props.manage ? [
        { id: "tags", label: t("friends-menu-tags"), disabled: props.busy, onSelect: () => openProfile(id, "tags") },
        {
          id: "group", label: t("friends-menu-group"), disabled: props.busy || !groups?.inviteGroups(id).length,
          onSelect: () => {
            setOpened(id);
            setInviteTarget(friend);
            queueMicrotask(() => listHost?.parentElement?.querySelector<HTMLElement>('[data-friend-group-picker] button')?.focus());
          },
        },
        { id: "remove", label: t("friends-detail-remove"), danger: true, disabled: props.busy, onSelect: () => openProfile(id, "remove") },
        { id: "block", label: t("chat-friend-block"), danger: true, disabled: props.busy,
          onSelect: () => { void props.manage?.(id, "block"); } },
      ] : []),
    ];
  };
  const openFriendRow = (id: string) => {
    setOpened(id);
    const activate = props.rows?.openFriend ?? ((_friend, profile) => profile());
    activate(() => friends().find(friend => friend.person.id === id), () => openProfile(id), () => sharedGroups().get(id));
  };
  const renderList = (groups?: Parameters<GroupPanelProps["children"]>[0]) => <>
    <div hidden={Boolean(form() || openFriend() || inviteTarget())} ref={element => { listHost = element; }}>
      <LimitNotice limit="friends" limits={props.limits} />
      <FriendsMixed model={props.model} selectedId={opened()} groupsOf={id => sharedGroups().get(id)}
        presentation={props.rows} onOpenProfile={openProfile} onOpen={openFriendRow}
        appsOf={props.appsOf ? friend => props.appsOf?.(friend.person.id)?.map(entry => entry.app) ?? [] : undefined}
        friendMenu={friend => friendMenu(friend, groups)} groupMenu={groups?.menu}
        groupList={props.separateGroups ? undefined : groups?.list}
        searchAction={<Menu label={t("friends-add-actions")} icon="plus" variant="primary" tourId="friend-actions" disabled={props.busy}
          items={[
            { id: "friend", label: t("friends-add-title"), tourId: "add-friend", onSelect: () => openForm("add") },
            ...(groups ? [{ id: "group", label: t("groups-new"), onSelect: groups.create }] : []),
            { id: "scan", label: t("friends-add-scan"), onSelect: () => openForm("scan") },
          ]} />}
        emptyAction={<div class="hx-actions">
          <Show when={groups}>{api => <Button variant="secondary" disabled={props.busy} onClick={() => api().create()}>{t("groups-new")}</Button>}</Show>
          <Button variant="secondary" disabled={props.busy} onClick={() => openForm("scan")}>{t("friends-add-scan")}</Button>
          <Button variant="primary" data-tour="add-friend" disabled={props.busy} onClick={() => openForm("add")}>{t("friends-list-empty-add")}</Button>
        </div>}
        selectedGroupId={groups?.selectedId} onOpenGroup={id => {
          const group = groups?.list.find(entry => entry.group.id === id)?.group;
          if (!group) return;
          const activate = props.rows?.openGroup ?? ((_group, detail) => detail());
          activate(group, () => groups?.open(id));
        }} />
      <Show when={props.showUnavailable && !props.groupApi}>
        <Button variant="secondary" disabled>{t("panel-not-available", { capability: "peer.groups" })}</Button>
      </Show>
      <Show when={props.showUnavailable && friends().length}>
        <Button variant="secondary" disabled>{t("panel-not-available", { capability: "peer.relayMarker" })}</Button>
      </Show>
      <p role="status" data-visually-hidden>{copied() ? t("friends-detail-copied") : ""}</p>
    </div>
    <Show when={inviteTarget()}>{friend =>
      <div data-friend-group-picker>
        <Screen title={t("friends-menu-group")} onBack={back} backLabel={t("friends-list-title")}>
          <For each={groups?.inviteGroups(friend().person.id)} fallback={<p>{t("friends-menu-no-groups")}</p>}>
            {group => <Button variant="secondary" disabled={groups?.busy}
              onClick={() => groups?.invite(group, friend(), back)}>{group.name}</Button>}
          </For>
        </Screen>
      </div>
    }</Show>
    <div ref={element => { detailHost = element; }} hidden={!openFriend()}>
      <Show when={!openApp() && openFriend()}>{friend => (
        <FriendDetailPanel friend={friend()} detail={detail(friend().person.id)} allTags={allTags()}
          entry={lastApp() ? undefined : entry()} onBack={back}
          onChat={props.rows || props.startConversation ? () => {
            if (props.rows) openFriendRow(friend().person.id);
            else props.startConversation?.(friend().person.id);
          } : undefined}
          apps={props.appsOf?.(friend().person.id)} selectedApp={lastApp()}
          onOpenApp={app => { setLastApp(appKey(app)); setOpenApp(app); }}
          manage={(action, value) => props.manage?.(friend().person.id, action, value) ?? Promise.resolve(false)} />
      )}</Show>
      <Show when={openFriend() && appView()}>{app => (
        <AppDetail app={app()} actions={props.appDirectory} username={props.self?.name} selfId={props.self?.id} onBack={closeApp} />
      )}</Show>
    </div>
    <Show when={form() === "add"}>
      <LimitNotice limit="friends" limits={props.limits} />
      <Show when={invalid()}><p role="alert">{t("panel-add-id-invalid")}</p></Show>
      <AddFriendSheet idOnly hideScanner model={{ state: props.busy ? "pending" : "composing", tab: "id",
        introduction: intro(), peerId: peerId(), status: props.busy ? t("requests-status-sending") : "", detail: "" }}
        onPeerIdChange={value => { setPeerId(value); setInvalid(false); }} onIntroductionChange={setIntro}
        onSend={friendsFull() ? undefined : () => { void send(); }} onCancel={closeForm} />
    </Show>
    <Show when={form() === "scan"}>
      <Screen title={t("friends-add-scan")} onBack={closeForm}>
        <Show when={cameraSupported()} fallback={<p>{t("friends-add-scan-camera-unavailable")}</p>}>
          <PeerIdScanner onClose={closeForm} onScan={value => {
            setPeerId(value);
            setInvalid(false);
            openForm("add");
          }} />
        </Show>
      </Screen>
    </Show>
  </>;

  return <Show when={props.groups && props.groupApi} fallback={renderList()}>{api =>
    <GroupPanel snapshot={props.groups!} friends={props.model} groups={api()} limits={props.limits}
      showChatUnavailable={props.groupChatUnavailable}
      canOpenChat={props.canOpenGroupChat}
      onOpenChat={group => props.rows?.openGroup(group, () => props.onSelectedGroupChange(group.id))}
      selectedId={() => props.separateGroups ? undefined : props.selectedGroupId()}
      onSelectedIdChange={props.onSelectedGroupChange}>{renderList}</GroupPanel>
  }</Show>;
}
