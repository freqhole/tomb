import { createEffect, createMemo, createSignal, For, on, onMount, Show, useContext } from "solid-js";
import type { PeerKey } from "../../../identity/foundation/index.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { FriendAction, FriendListViewModel, FriendView } from "../../../panel/view-models/friend-list.js";
import { friendDetailView } from "../../../panel/view-models/friend-detail.js";
import type { OutgoingFriendRequestView } from "../../../panel/view-models/friend-requests.js";
import type { PeerSnapshot } from "../../../peer/api.js";
import type { PeerGroups, PeerGroupsSnapshot } from "../../../peer/groups.js";
import { parseFriendInput } from "../../../share/peer-addr.js";
import { findApp, type AppDirectory, type AppView } from "../apps/app-directory.js";
import { AppDetail } from "../apps/app-detail.jsx";
import type { createMemberAppDirectory } from "../apps/member-app-directory.js";
import { AddFriendSheet } from "../friends/add-friend-sheet.jsx";
import type { AppRowView } from "../apps/app-row.jsx";
import type { FriendAppView } from "../friends/friend-detail.jsx";
import { FriendsMixed } from "../friends/friends-mixed.jsx";
import type { PeopleRows } from "../friends/people-rows.js";
import { PeerIdScanner } from "../friends/peer-id-scanner.jsx";
import { GroupPanel, type GroupPanelProps } from "../groups/group-panel.jsx";
import { useT } from "../i18n/context.jsx";
import { Menu, type MenuAction } from "../patterns/menu/index.jsx";
import { Screen } from "../patterns/screen/index.jsx";
import { sharedGroupNames } from "../people/person-profile-ref.jsx";
import { BadgeCount, Button } from "../primitives/index.js";
import { LimitNotice } from "../shared/limit-notice.jsx";
import { JoinInvite, type JoinInviteSource } from "../requests/join-invite.jsx";
import { ShareProfile } from "../shared/peer-key-display.jsx";
import { FriendDetailPanel, PendingDetailPanel, type FriendDetailEntry } from "./friend-detail-panel.jsx";
import { WorkspaceDetail, WorkspaceLayout } from "./workspace-layout.jsx";

export function FriendsTab(props: {
  model: FriendListViewModel;
  groups?: PeerGroupsSnapshot;
  limits?: PeerSnapshot["limits"];
  groupApi?: PeerGroups;
  selectedGroupId: () => string | undefined;
  onSelectedGroupChange: (id: string | undefined) => void;
  busy: boolean;
  addFriend: (key: PeerKey, introduction: string) => Promise<boolean>;
  openedFriend?: { id: string };
  onOpenedFriendClose?: () => void;
  inviteSource?: JoinInviteSource;
  manage?: (personId: string, action: FriendAction, value?: string) => Promise<boolean>;
  showUnavailable?: boolean;
  separateGroups?: boolean;
  rows?: PeopleRows;
  requestedProfile?: string;
  activeFriend?: string;
  onProfileOpened?: () => void;
  appsOf?: (personId: string) => readonly FriendAppView[] | undefined;
  /** the apps the host knows; a profile's app rows open their detail. */
  appDirectory?: AppDirectory;
  friendAppDirectory?: ReturnType<typeof createMemberAppDirectory>;
  friendIdentity?: (friend: FriendView) => string | undefined;
  self?: { id: string; name: string };
  shareUrls?: readonly string[];
  // opens (or starts) the direct conversation with a friend when chat lives in its own tab.
  startConversation?: (personId: string) => void;
  groupChatUnavailable?: boolean;
  canOpenGroupChat?: (id: string) => boolean;
  /** unread messages in the direct chat with a friend, badged on their row in the wide layout. */
  unreadOf?: (personId: string) => number;
  mutedOf?: (personId: string) => boolean;
  /** the last message in the direct chat with a friend, shown on their row in the wide layout. */
  previewOf?: (personId: string) => string | undefined;
  /** the host's apps, listed in their own section of the wide layout's list. */
  apps?: readonly AppRowView[];
  selectedApp?: string;
  onOpenApp?: (id: string) => void;
  /** sent requests not answered yet, listed as pending rows until they become friends. */
  pending?: readonly OutgoingFriendRequestView[];
  /** restored friends still waiting to confirm; a row opens a chat that queues until they do. */
  waiting?: readonly PersonView[];
  /** retries a queued request through the outbox. */
  resend?: (outboxId: string) => Promise<boolean>;
}) {
  const t = useT();
  const layout = useContext(WorkspaceLayout);
  const [peerId, setPeerId] = createSignal("");
  const [intro, setIntro] = createSignal("");
  const [invalid, setInvalid] = createSignal(false);
  const [form, setForm] = createSignal<"add" | "scan" | "invite" | "share">();
  const [cameraSupported, setCameraSupported] = createSignal(false);
  const [opened, setOpened] = createSignal<string>();
  const [showing, setShowing] = createSignal(false);
  const [entry, setEntry] = createSignal<FriendDetailEntry>();
  const [inviteTarget, setInviteTarget] = createSignal<FriendView>();
  const [copied, setCopied] = createSignal(false);
  const [openApp, setOpenApp] = createSignal<FriendAppView>();
  const [lastApp, setLastApp] = createSignal<string>();
  const [pendingId, setPendingId] = createSignal<string>();
  const [pendingShown, setPendingShown] = createSignal(false);
  const openPending = () => pendingShown() && props.pending?.find(request => request.id === pendingId());
  const openPendingRow = (id: string) => {
    layout?.activate?.();
    setForm(undefined);
    setShowing(false);
    setInviteTarget(undefined);
    props.rows?.closeThread?.();
    props.onSelectedGroupChange(undefined);
    setPendingId(id);
    setPendingShown(true);
  };
  const closePending = () => {
    setPendingShown(false);
    queueMicrotask(() => listHost?.querySelector('.hx-people-row--pending[aria-current="true"]')
      ?.closest<HTMLElement>('[role="listitem"]')?.focus());
  };
  const appKey = (app: FriendAppView) => app.id ?? app.app;
  const hostedApp = () => {
    const row = openApp();
    return row && props.friendAppDirectory?.hostedBy(opened() ?? "").find(app => app.id === row.id);
  };
  // an app the host has no entry for still opens, showing what the profile told us.
  const appView = (): AppView | undefined => {
    const row = openApp();
    if (!row) return undefined;
    return hostedApp() ?? (row.authority ? undefined
      : findApp(props.appDirectory, appKey(row)) ?? findApp(props.appDirectory, row.app)) ??
      { id: appKey(row), name: row.app, icon: row.icon, description: row.description,
        authority: row.authority, access: row.shared ? "member" : "none" };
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
  // in the wide layout the search, primary action and filters sit in the sidebar head.
  const toolsHost = () => layout?.wide() ? layout.head?.() : undefined;
  const sharedQuery = () => layout?.wide() || Boolean(layout?.canExpand);
  const onQueryChange = createMemo(() => sharedQuery() ? layout?.setQuery : undefined);
  const closeForm = () => {
    setForm(undefined);
    if (props.openedFriend) props.onOpenedFriendClose?.();
    queueMicrotask(() => (toolsHost() ?? listHost)?.querySelector<HTMLElement>("[data-search-action] button")?.focus());
  };
  const openForm = (next: "add" | "scan" | "invite" | "share") => {
    layout?.activate?.();
    setShowing(false);
    setInviteTarget(undefined);
    if (layout?.wide()) {
      props.rows?.closeThread?.();
      props.onSelectedGroupChange(undefined);
    }
    setForm(next);
    setPendingShown(false);
    queueMicrotask(() => (layout?.wide() ? layout.pane() : listHost?.parentElement)?.querySelector<HTMLElement>(next === "add"
      ? '[data-tour="friend-id"]' : '[data-screen-header] button')?.focus({ preventScroll: true }));
  };
  const prefill = (id: string) => {
    setPeerId(id);
    setInvalid(false);
    openForm("add");
  };
  createEffect(on(() => props.openedFriend, (target, previous) => {
    if (target) {
      setIntro("");
      prefill(target.id);
    } else if (previous) {
      if (form() === "add") setForm(undefined);
      setPeerId("");
      setIntro("");
    }
  }));
  const back = () => {
    setShowing(false);
    setOpenApp(undefined);
    setLastApp(undefined);
    setInviteTarget(undefined);
    queueMicrotask(() => listHost?.querySelector('.hx-people-row--friend [aria-current="true"]')
      ?.closest<HTMLElement>('[role="listitem"]')?.focus());
  };
  const send = async () => {
    const key = parseFriendInput(peerId());
    setInvalid(!key);
    if (key && await props.addFriend(key, intro())) {
      setPeerId("");
      setIntro("");
      closeForm();
    }
  };
  onMount(() => setCameraSupported(typeof navigator.mediaDevices?.getUserMedia === "function"));

  const openProfile = (id: string, next: FriendDetailEntry = "profile") => {
    if (!props.manage) return;
    layout?.activate?.();
    if (layout?.wide()) {
      setForm(undefined);
      setInviteTarget(undefined);
      props.rows?.closeThread?.();
      props.onSelectedGroupChange(undefined);
    }
    setEntry(next);
    setPendingShown(false);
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
            layout?.activate?.();
            if (layout?.wide()) {
              setShowing(false);
              setForm(undefined);
              props.rows?.closeThread?.();
              props.onSelectedGroupChange(undefined);
            }
            setOpened(id);
            setInviteTarget(friend);
            queueMicrotask(() => (layout?.wide() ? layout.pane() : listHost?.parentElement)
              ?.querySelector<HTMLElement>('[data-friend-group-picker] button')?.focus());
          },
        },
        { id: "remove", label: t("friends-detail-remove"), danger: true, disabled: props.busy, onSelect: () => openProfile(id, "remove") },
        { id: "block", label: t("chat-friend-block"), danger: true, disabled: props.busy,
          onSelect: () => { void props.manage?.(id, "block"); } },
      ] : []),
    ];
  };
  const openFriendRow = (id: string) => {
    setPendingShown(false);
    if (layout?.wide()) setForm(undefined);
    if (layout?.wide() && !props.rows && props.startConversation) {
      setOpened(id);
      props.startConversation(id);
      return;
    }
    layout?.activate?.();
    if (layout?.wide() && props.rows) {
      setShowing(false);
      setOpenApp(undefined);
      setLastApp(undefined);
      props.onSelectedGroupChange(undefined);
    }
    setOpened(id);
    const activate = props.rows?.openFriend ?? ((_friend, profile) => profile());
    const waiting = props.waiting?.find(person => person.id === id);
    activate(() => friends().find(friend => friend.person.id === id) ?? (waiting && { person: waiting, presence: "unknown" }),
      () => openProfile(id), () => sharedGroups().get(id));
  };
  const actions = (groups?: Parameters<GroupPanelProps["children"]>[0]) =>
    <Menu label={t("friends-add-actions")} icon="plus" variant="primary" tourId="friend-actions" disabled={props.busy}
      items={[
        { id: "friend", label: t("friends-add-title"), tourId: "add-friend", onSelect: () => openForm("add") },
        { id: "invite", label: t("invite-join-title"), onSelect: () => openForm("invite") },
        ...(groups ? [{ id: "group", label: t("groups-new"), onSelect: () => { layout?.activate?.(); groups.create(); } }] : []),
        { id: "scan", label: t("friends-add-scan"), onSelect: () => openForm("scan") },
        ...(props.self ? [{ id: "share", label: t("friends-share-profile"), onSelect: () => openForm("share") }] : []),
        ...(layout?.wide() && (props.rows || props.startConversation) ? [{
          id: "chat", label: t("chat-conversations-new"), onSelect: () => {
            layout.setQuery?.("");
            queueMicrotask(() => toolsHost()?.querySelector<HTMLInputElement>('[type="search"]')?.focus());
          },
        }] : []),
      ]} />;
  const renderList = (groups?: Parameters<GroupPanelProps["children"]>[0]) => <>
    <div hidden={Boolean(!layout?.wide() && (form() || openFriend() || inviteTarget() || openPending()))} ref={element => { listHost = element; }}>
      <LimitNotice limit="friends" limits={props.limits} />
      <FriendsMixed model={props.model} query={sharedQuery() ? layout?.query?.() : undefined}
        onQueryChange={onQueryChange()}
        showSearchWhenEmpty={Boolean(layout?.wide())}
        searchLabel={layout?.wide() ? t("directory-search") : undefined} toolsHost={toolsHost()}
        unreadOf={layout?.wide() && !props.rows && props.unreadOf ? friend => {
          const count = props.unreadOf?.(friend.person.id) ?? 0;
          return <><Show when={props.mutedOf?.(friend.person.id)}><span>{t("chat-muted")}</span></Show>{count > 0 && <span class="hx-chat-inline__badge">
            <BadgeCount count={count} offset="none" label={t("chat-conversations-unread", { count })}>{null}</BadgeCount>
          </span>}</>;
        } : undefined}
        previewOf={layout?.wide() && !props.rows && props.previewOf ? friend => props.previewOf?.(friend.person.id) : undefined}
        appList={props.apps} selectedAppId={props.selectedApp} onOpenApp={app => {
          setForm(undefined);
          setShowing(false);
          setPendingShown(false);
          setInviteTarget(undefined);
          props.onOpenApp?.(app.id ?? app.app);
        }}
        pending={props.pending} selectedPendingId={pendingShown() || !layout?.wide() ? pendingId() : undefined}
        waiting={props.waiting}
        onOpenPending={openPendingRow}
        selectedId={layout?.wide() ? props.activeFriend ?? (layout.active?.() ? opened() : undefined) : opened()} groupsOf={id => sharedGroups().get(id)}
        presentation={props.rows} onOpenProfile={openProfile} onOpen={openFriendRow}
        appsOf={props.appsOf ? friend => props.appsOf?.(friend.person.id)?.map(entry => entry.app) ?? [] : undefined}
        friendMenu={friend => friendMenu(friend, groups)} groupMenu={groups?.menu}
        groupList={props.separateGroups ? undefined : groups?.list}
        searchAction={actions(groups)}
        emptyAction={!layout?.wide() && <div class="hx-actions">
          <Show when={groups}>{api => <Button variant="secondary" disabled={props.busy} onClick={() => api().create()}>{t("groups-new")}</Button>}</Show>
          <Button variant="secondary" disabled={props.busy} onClick={() => openForm("invite")}>{t("invite-join-title")}</Button>
          <Button variant="secondary" disabled={props.busy} onClick={() => openForm("scan")}>{t("friends-add-scan")}</Button>
          <Show when={props.self}><Button variant="secondary" disabled={props.busy} onClick={() => openForm("share")}>{t("friends-share-profile")}</Button></Show>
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
      <p role="status" data-visually-hidden>{copied() ? t("copy-copied") : ""}</p>
    </div>
    <Show when={inviteTarget()}>{friend => <WorkspaceDetail>
      <div data-friend-group-picker>
        <Screen title={t("friends-menu-group")} onBack={back} backLabel={t("friends-list-title")}>
          <For each={groups?.inviteGroups(friend().person.id)} fallback={<p>{t("friends-menu-no-groups")}</p>}>
            {group => <Button variant="secondary" disabled={groups?.busy}
              onClick={() => groups?.invite(group, friend(), back)}>{group.name}</Button>}
          </For>
        </Screen>
      </div></WorkspaceDetail>
    }</Show>
    <Show when={openFriend()}><WorkspaceDetail><div ref={element => { detailHost = element; }}>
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
        <AppDetail app={app()} actions={hostedApp() ? props.friendAppDirectory
          : app().access !== "none" ? props.appDirectory : undefined} username={props.self?.name} selfId={props.self?.id}
          friends={props.model.groups.flatMap(group => group.friends)} friendIdentity={props.friendIdentity} onBack={closeApp} />
      )}</Show>
    </div></WorkspaceDetail></Show>
    <Show when={openPending()}>{request => <WorkspaceDetail>
      <PendingDetailPanel request={request()} onBack={closePending} resend={props.resend}
        remove={props.manage ? () => props.manage!(request().person.id, "remove") : undefined} />
    </WorkspaceDetail>}</Show>
    <Show when={form() === "add"}><WorkspaceDetail>
      <LimitNotice limit="friends" limits={props.limits} />
      <Show when={invalid()}><p role="alert">{t("panel-add-id-invalid")}</p></Show>
      <AddFriendSheet model={{ state: props.busy ? "pending" : "composing",
        introduction: intro(), peerId: peerId(), status: props.busy ? t("requests-status-sending") : "", detail: "" }}
        onPeerIdChange={value => { setPeerId(value); setInvalid(false); }} onIntroductionChange={setIntro}
        onSend={friendsFull() ? undefined : () => { void send(); }} onCancel={closeForm} />
    </WorkspaceDetail></Show>
    <Show when={form() === "scan"}><WorkspaceDetail>
      <Screen title={t("friends-add-scan")} onBack={closeForm}>
        <Show when={cameraSupported()} fallback={<p>{t("friends-add-scan-camera-unavailable")}</p>}>
          <PeerIdScanner onClose={closeForm} onScan={prefill} />
        </Show>
      </Screen>
    </WorkspaceDetail></Show>
    <Show when={form() === "invite"}><WorkspaceDetail>
      <JoinInvite source={props.inviteSource} onClose={closeForm} />
    </WorkspaceDetail></Show>
    <Show when={form() === "share" && props.self}>{self => <WorkspaceDetail>
      <Screen title={t("friends-share-profile")} onBack={closeForm}>
        <ShareProfile id={self().id} shareUrls={props.shareUrls} />
      </Screen>
    </WorkspaceDetail>}</Show>
  </>;

  return <Show when={props.groups && props.groupApi} fallback={renderList()}>{api =>
    <GroupPanel snapshot={props.groups!} friends={props.model} groups={api()} limits={props.limits}
      showChatUnavailable={props.groupChatUnavailable}
      canOpenChat={props.canOpenGroupChat}
      onOpenChat={group => props.rows?.openGroup(group, () => props.onSelectedGroupChange(group.id))}
      selectedId={() => props.separateGroups && (!layout?.wide() || !layout.active?.()) ? undefined : props.selectedGroupId()}
      onSelectedIdChange={props.onSelectedGroupChange}>{renderList}</GroupPanel>
  }</Show>;
}
