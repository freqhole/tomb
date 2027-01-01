import { Dialog } from "@kobalte/core/dialog";
import { createEffect, createMemo, mergeProps, on, untrack, createResource, createSignal, createUniqueId, onCleanup, onMount, For, Show, useContext, type ComponentProps, type JSX } from "solid-js";
import { Dynamic, Portal } from "solid-js/web";
import { logger } from "../../../log.js";
import type { LocalPeer, Peer, PeerFailure, PeerResult, PeerSnapshot } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { FriendView } from "../../../panel/view-models/friend-list.js";
import { parsePeerKey } from "../../../identity/foundation/index.js";
import { useT } from "../i18n/context.jsx";
import { findApp } from "../apps/app-directory.js";
import type { AppDirectory, AppView } from "../apps/app-directory.js";
import { createPeerAppDirectory, createPeerInviteDirectory } from "../apps/peer-invite-directory.js";
import { createMemberAppDirectory, isMemberAppRowId } from "../apps/member-app-directory.js";
import type { SecurityDevicesSectionProps } from "../devices/security-devices.jsx";
import { InboxList } from "../inbox/inbox-list.jsx";
import { RestoreLanding } from "../first-run/first-run.jsx";
import { PanelToolbar } from "../panel-shell/panel-toolbar.jsx";
import { TabBar } from "../patterns/tab-bar/index.jsx";
import { PersonProfiles, sharedGroupNames } from "../people/person-profile-ref.jsx";
import { PanelDestination, type PanelDestinations } from "./destination.jsx";
import { ProfileTab } from "./profile-tab.jsx";
import { navigate, type SocialPanelRoute } from "./route.js";
import { directoryRows, panelTabs, panelUnreadMessages, threadFriend, type SocialPanelConfig } from "./tabs.jsx";
import { WORKSPACE_WIDE_REM, WorkspaceDetail, WorkspaceFrame, WorkspaceLayout } from "./workspace-layout.jsx";
import { BadgeCount, Button, IconButton } from "../primitives/index.js";
import { statusLineText } from "../presentation/presentation-card.jsx";
import { createNotificationControls, type NotificationControls } from "../../../sounds/sounds.js";
import { createWebAudioSoundPort } from "../../../sounds/web-audio.js";
import { notificationPreferenceStorage } from "../../../sounds/preferences.js";
import type { NotificationSink } from "../../../inbox/read-model/contracts.js";
import { NotificationThread, useNotificationContext } from "./notification-context.js";
import type { JoinInviteSource } from "../requests/join-invite.jsx";
import { createJoinInviteSource, type JoinInviteSourceOptions } from "../requests/join-invite-source.js";

const log = logger("solid.social.panel");

// PROFILE_PRESENTATION_NAMESPACE, written out so the core UI chunk stays free of zod.
const PRESENTATION_NAMESPACE = "presentation";

/** the app namespaces a person shows on their profile, which name the apps they use. */
const publishedApps = (person: PersonView | undefined) =>
  Object.keys(person?.ext ?? {}).filter(namespace => namespace !== PRESENTATION_NAMESPACE);

export interface SocialPanelFlyoutRenderProps {
  open: boolean;
  onClose: () => void;
  anchor: HTMLElement | undefined;
  id?: string;
  children: JSX.Element;
}

export interface SocialPanelTriggerProps {
  me: PersonView;
  connection: "online" | "connecting" | "offline";
  requestCount?: number;
  notificationCount?: number;
  badgeMax?: number;
  open: boolean;
  onToggle: () => void;
  ariaControls: string;
  extra?: JSX.Element;
}

export function SocialPanelTrigger(props: SocialPanelTriggerProps) {
  return <PanelToolbar me={props.me} presence={props.connection} requestCount={props.requestCount ?? 0}
    notificationCount={props.notificationCount} badgeMax={props.badgeMax}
    open={props.open} onToggle={props.onToggle} ariaControls={props.ariaControls} extra={props.extra} />;
}

export interface SocialPanelFlyoutProps extends SocialPanelFlyoutRenderProps {
  ariaLabel: string;
  class?: string;
  id?: string;
  dismissOnClickOutside?: boolean;
}

export function SocialPanelFlyout(props: SocialPanelFlyoutProps) {
  const layout = useContext(WorkspaceLayout);
  let root: HTMLDivElement | undefined;
  onMount(() => {
    const toolbar = () => props.anchor?.closest(".hx-panel-toolbar");
    const ownsOverlay = (target: EventTarget | null) => {
      const overlay = target instanceof Element && target.closest<HTMLElement>('[data-hx-pattern="menu"], [data-hx-pattern="hover-card"]');
      if (!overlay) return false;
      // a combobox controls the listbox inside its overlay rather than the overlay itself.
      return [root, toolbar()].some(scope => Array.from(scope?.querySelectorAll("[aria-controls]") ?? [])
        .some(trigger => overlay.contains(document.getElementById(trigger.getAttribute("aria-controls") ?? ""))));
    };
    const outside = (event: PointerEvent) => {
      if (props.dismissOnClickOutside !== false && !layout?.wide() && props.open && root && event.target instanceof Node &&
        !root.contains(event.target) && !toolbar()?.contains(event.target) &&
        !props.anchor?.contains(event.target) && !ownsOverlay(event.target)) props.onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (props.open && !layout?.wide() && event.key === "Escape") queueMicrotask(() => {
        if (props.open && !event.defaultPrevented) props.onClose();
      });
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    });
  });
  return (
    <div ref={element => { root = element; }} id={props.id} class={props.class} aria-label={props.ariaLabel}
      hidden={!props.open}>
      <Show when={props.open}>{props.children}</Show>
    </div>
  );
}

export interface SocialPanelProps extends SocialPanelConfig, PanelDestinations {
  peer: Peer | RemotePeer;
  /** overrides the peer-backed invite source, for example in a scenario. */
  inviteSource?: JoinInviteSource;
  /** identifies the host app for invite matching; never inferred from an invite. */
  inviteResource?: JoinInviteSourceOptions;
  /** host share-link forms for profiles and as a fallback for app invites. */
  hostShareConfig?: Pick<AppView, "shareUrls" | "deepLinks">;
  onLinkDevice?: () => void;
  security?: SecurityDevicesSectionProps;
  /** the host owns this route when supplied, including back and tab changes. */
  route?: SocialPanelRoute;
  onRouteChange?: (route: SocialPanelRoute) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** set to false to hide the full-window Workspace action, which is available by default on wide windows. */
  expandable?: boolean;
  showUnavailable?: boolean;
  dismissOnClickOutside?: boolean;
  Flyout?: (props: SocialPanelFlyoutRenderProps) => JSX.Element;
  /** host-provided sections; ids must be unique, nonempty, and contain no whitespace. */
  extraTabs?: readonly { id: string; label: string; content: JSX.Element }[];
  /** share these controls with the host notification sink to honor the master switch. */
  notifications?: NotificationControls;
  /** system display runs through the same controls as settings and sounds. */
  notificationSink?: NotificationSink;
  /** desktop shells can report their window focus instead of webview document focus. */
  notificationFocused?: boolean;
  /** host-owned or inline thread, where the panel does not own the conversation route. */
  viewingThread?: string;
}

/**
 * `open` and `onOpenChange` control the closed-by-default panel. `Flyout` receives its state,
 * close callback, trigger anchor and panel content so hosts can place it; the default is an
 * anchored popover. `dismissOnClickOutside` defaults to true for the default flyout; a custom
 * `Flyout` controls its own dismissal. `showUnavailable` opts into capability placeholders.
 * chat defaults to inline and groups default to mixed.
 */
export function SocialPanel(props: SocialPanelProps) {
  const [selectedGroupId, setSelectedGroupId] = createSignal<string>();
  const inviteSource = createMemo(() => props.inviteSource ?? ("invites" in (props.peer ?? {})
    ? createJoinInviteSource(props.peer, props.inviteResource) : undefined));
  const layout = useContext(WorkspaceLayout);
  const panel = () => <Show keyed when={props.peer} fallback={<LoadingTrigger />}>{peer => <ConnectedPanel {...props} peer={peer} inviteSource={inviteSource()}
    selectedGroupId={selectedGroupId} onSelectedGroupChange={setSelectedGroupId} />}</Show>;
  return <Show when={props.expandable !== false && !layout} fallback={panel()}>
    <ExpandablePanel>{panel()}</ExpandablePanel>
  </Show>;
}

/** the trigger before any profile data settles: an empty avatar with the comet ring, beside a closed panel so hosts lay it out like the real one. */
function LoadingTrigger() {
  return <div class="hx-social-panel-root"><div class="hx-workspace__controls"><PanelToolbar presence="connecting" requestCount={0} /></div><div hidden /></div>;
}

function ExpandablePanel(props: { children: JSX.Element }) {
  const t = useT();
  let origin!: HTMLDivElement;
  const [dialog, setDialog] = createSignal<HTMLDivElement>();
  const [expanded, setExpanded] = createSignal(false);
  const [canExpand, setCanExpand] = createSignal(false);
  const [theme, setTheme] = createSignal<string>();
  const leave = () => {
    setExpanded(false);
    queueMicrotask(() => origin.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]')?.focus({ preventScroll: true }));
  };
  onMount(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(`(min-width: ${WORKSPACE_WIDE_REM}rem)`);
    const sync = () => {
      setCanExpand(media.matches);
      if (!media.matches && expanded()) leave();
    };
    sync();
    media.addEventListener("change", sync);
    onCleanup(() => media.removeEventListener("change", sync));
  });
  const expand = () => {
    setTheme(origin.closest("[data-theme]")?.getAttribute("data-theme") ?? undefined);
    setExpanded(true);
  };
  return <>
    <div class="hx-workspace-origin" ref={element => { origin = element; }} />
    <Dialog open={expanded()} onOpenChange={open => { if (!open) leave(); }}>
      <Dialog.Portal>
        <Dialog.Content ref={setDialog} class="hx-workspace-dialog" data-theme={theme()}
          aria-label={t("panel-workspace")} aria-modal="true" onInteractOutside={event => event.preventDefault()}
          onEscapeKeyDown={event => { event.preventDefault(); leave(); }} />
      </Dialog.Portal>
      <Portal mount={(expanded() && dialog()) || origin}>
        <WorkspaceFrame popover={{ expanded, canExpand, expand, leave }}>
          {() => props.children}
        </WorkspaceFrame>
      </Portal>
    </Dialog>
  </>;
}

function ConnectedPanel(props: SocialPanelProps & {
  selectedGroupId: () => string | undefined;
  onSelectedGroupChange: (id: string | undefined) => void;
}) {
  const t = useT();
  const layout = useContext(WorkspaceLayout);
  const flyoutId = createUniqueId();
  let panelRoot: HTMLDivElement | undefined;
  const [uncontrolledOpen, setUncontrolledOpen] = createSignal(props.open ?? false);
  const open = () => props.open ?? uncontrolledOpen();
  const setOpen = (next: boolean) => {
    if (props.open === undefined) setUncontrolledOpen(next);
    props.onOpenChange?.(next);
  };
  const close = () => {
    setOpen(false);
    queueMicrotask(() => {
      if (!open()) panelRoot?.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]')?.focus();
    });
  };
  const [revision, refresh] = createSignal(0);
  const [appRevision, refreshApps] = createSignal(0);
  const [snapshot] = createResource(revision, () => props.peer.snapshot());
  createEffect(on(open, visible => {
    if (visible) {
      refresh(value => value + 1);
      refreshApps(value => value + 1);
    }
  }, { defer: true }));
  const [localRoute, setLocalRoute] = createSignal<SocialPanelRoute>({ tab: "friends" });
  const route = () => props.route ?? localRoute();
  const routeTarget = () => route().screens?.at(-1);
  const select = (next: SocialPanelRoute) => {
    setFailed(false);
    if (props.route === undefined) setLocalRoute(next);
    props.onRouteChange?.(next);
  };
  const choose = (tab: string) => select({ tab });
  // after a restore the panel opens on settings, where the devices list waits with what came back.
  if (useContext(RestoreLanding)) onMount(() => {
    choose("settings");
    setOpen(true);
  });
  const back = () => select({ ...route(), screens: route().screens?.slice(0, -1) });
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const [failure, setFailure] = createSignal<string>();
  const profile = "profile" in props.peer ? props.peer.profile : undefined;
  const groupApi = "groups" in props.peer ? props.peer.groups : undefined;
  onCleanup(props.peer.subscribe(() => refresh(value => value + 1)));

  const run = async (command: () => Promise<PeerResult>, explain?: (result: PeerFailure) => string | undefined) => {
    if (busy()) return false;
    setBusy(true);
    setFailed(false);
    setFailure(undefined);
    try {
      const result = await command();
      if (result.ok) return true;
      log.error("command-refused", "social command refused");
      setFailure(explain?.(result));
    } catch {
      log.error("command-failed", "social command failed");
    } finally {
      setBusy(false);
    }
    setFailed(true);
    return false;
  };
  const addFriendFailure = (result: PeerFailure) =>
    result.reason === "limit_reached" && result.limit === "friends" ? t("limits-friends", { max: result.max })
      : result.reason === "refused" ? t("friends-add-failed-refused")
        : result.reason === "failed" ? t("friends-add-failed-saved") : undefined;
  const runProfileUpdate = async (command: () => Promise<PeerResult>): Promise<PeerResult> => {
    if (busy()) return { ok: false, reason: "busy", detail: "another panel action is in progress" };
    setBusy(true);
    setFailed(false);
    try {
      const result = await command();
      if (!result.ok && result.reason !== "invalid_profile") {
        log.error("profile-refused", "profile update refused");
        setFailed(true);
      }
      return result;
    } catch {
      log.error("profile-failed", "profile update failed");
      setFailed(true);
      return { ok: false, reason: "failed", detail: "profile update failed" };
    } finally {
      setBusy(false);
    }
  };
  function PanelView(view: { snapshot: PeerSnapshot }) {
    const peer = props.peer;
    const [requestedProfile, setRequestedProfile] = createSignal<string>();
    const [conversation, setConversation] = createSignal<{ id: string; friend?: FriendView }>();
    const canEdit = () => profile !== undefined && peer.capabilities?.().has("setProfile");
    const friends = createMemo(() => new Map(view.snapshot.friends.groups
      .flatMap(group => group.friends.map(friend => [friend.person.id, friend] as const))));
    // a restored friend waiting to confirm opens a queued chat only; it never joins `friends`.
    const chatFriend = (id: string): FriendView | undefined => friends().get(id) ?? (() => {
      const person = view.snapshot.waiting?.friends.find(entry => entry.id === id);
      return person && { person, presence: "unknown" as const };
    })();
    const invitePeer = "admin" in peer && "shares" in peer ? peer as LocalPeer | RemotePeer : undefined;
    const current = () => !snapshot.loading && !snapshot.error;
    const shareConfig = () => props.hostShareConfig;
    const peerApps = invitePeer && "administeredResources" in invitePeer
      ? createPeerAppDirectory(invitePeer, () => props.appDirectory ? false : revision(), {
        snapshot: () => view.snapshot, refresh: appRevision, current, nameOf: id => friends().get(id)?.person.name,
      }) : undefined;
    const peerInvites = peerApps && invitePeer
      ? createPeerInviteDirectory(() => peerApps, invitePeer, shareConfig, () => false, { current, invalidateRoute: peerApps.invalidateRoute })
      : undefined;
    const hostInvites = invitePeer ? createPeerInviteDirectory(() => props.appDirectory, invitePeer, shareConfig) : undefined;
    const hostDirectory = () => hostInvites?.directory() ?? props.appDirectory;
    const peerDirectory = (): AppDirectory | undefined => peerInvites?.directory() ?? peerApps;
    const profileApps = createMemo(() => {
      const host = hostDirectory();
      const bound = peerDirectory();
      return host ?? (bound && { ...bound, apps: bound.apps.filter(app => !app.adminRoute) });
    });
    const appDirectory = createMemo(() => {
      const host = hostDirectory();
      const bound = peerDirectory();
      if (!host || !bound) return host ?? bound;
      return {
        apps: [...host.apps, ...bound.apps],
        requestActionsFor: (id: string) => {
          const owner = isMemberAppRowId(id) ? bound : host;
          return owner.requestActionsFor?.(id) ?? owner;
        },
      };
    });
    const appActions = (id: string) => {
      const bound = peerDirectory();
      if (bound?.apps.some(app => app.adminRoute && app.id === id)) return bound;
      return isMemberAppRowId(id) ? memberApps.forDetail(id) : hostDirectory() ?? bound;
    };
    const memberApps = createMemberAppDirectory(() => view.snapshot,
      "access" in peer ? peer : { apps: peer.apps, inbox: peer.inbox },
      id => friends().get(id)?.person.name, run);
    const listedApps = createMemo(() => {
      const apps = appDirectory()?.apps ?? [];
      const adminIds = new Set(apps.filter(app => app.adminRoute).map(app => app.id));
      return { apps: [...apps, ...memberApps.apps.filter(app => !adminIds.has(app.id))] };
    });
    // the inbox keeps the admin directory's actions and adds the member rows an admin added this person to.
    const inboxApps = createMemo((): AppDirectory | undefined => {
      const directory = appDirectory();
      const added = memberApps.apps.filter(app => app.added && !directory?.apps.some(row => row.id === app.id));
      return added.length ? { ...directory, apps: [...directory?.apps ?? [], ...added] } : directory;
    });
    const appFriends = createMemo(() => [...friends().values()]);
    // snapshot friends are projected from resolved friend-edge peer keys, not transport node ids.
    const friendIdentity = (friend: FriendView) => {
      const known = friends().get(friend.person.id);
      if (!known) return undefined;
      const parsed = parsePeerKey(known.person.id);
      return parsed.ok ? parsed.peer_key : undefined;
    };
    const sharedGroups = createMemo(() => sharedGroupNames(view.snapshot.groups));
    const label = () => t("panel-region", { name: view.snapshot.self.name });
    // keep the badge in sync for waiting items that may come from the host rather than peer inbox rows.
    const waiting = createMemo(() => [
      ...view.snapshot.requests.incoming.filter(request => request.status === "pending").map(request => `request:${request.id}`),
      ...view.snapshot.groups.invites.map(invitation => `invite:${invitation.id}`),
      ...(appDirectory()?.apps ?? []).flatMap(app => app.access === "admin"
        ? (app.knocks ?? []).map(knock => `knock:${app.id}:${knock.id}`) : []),
      ...(view.snapshot.access?.consent ?? []).map(request => `consent:${request.id}`),
      ...memberApps.apps.flatMap(app => app.added?.unread ? [`added:${app.id}`] : []),
    ]);
    const [seen, setSeen] = createSignal<ReadonlySet<string>>(new Set());
    const markAllSeen = async () => {
      const ids = new Set(waiting());
      const peerNotifications = peer.notifications;
      if (peerNotifications && !await run(async () => {
        const result = await peerNotifications.markAllRead({
          kind: ["friend-request", "request-outcome", "request-failed", "group-invite", "knock", "share", "app-added"],
        });
        return result.ok ? result : { ok: false, reason: "failed", detail: result.detail ?? result.reason };
      })) return;
      setSeen(ids);
    };
    const badges = createMemo(() => ({
      seenWaiting: waiting().filter(id => seen().has(id)).length,
      requests: view.snapshot.requests,
      groups: view.snapshot.groups,
      unreadMessages: panelUnreadMessages(props, view.snapshot.chat.unreadTotal),
      unreadShares: props.shares?.shares.filter(share => share.unread).length ?? 0,
      appKnocks: (appDirectory()?.apps ?? []).reduce((sum, app) => sum + (app.access === "admin" ? app.knocks?.length ?? 0 : 0), 0)
        + (view.snapshot.access?.consent.length ?? 0),
      protection: props.security?.protection,
    }));
    const apps = props.peer.apps && "revoke" in props.peer.apps ? props.peer.apps : undefined;
    const consent = apps && {
      request: (id: string) => view.snapshot.access?.consent.find(request => request.id === id),
      answer: (id: string, decision: "granted" | "read-only" | "declined") => void run(async () => {
        const result = await (decision === "declined" ? apps.decline(id) : apps.grant(id, { access: decision === "read-only" ? "read-only" : "full" }));
        if (result.ok) back();
        return result.ok ? result : { ok: false, reason: "failed", detail: result.detail };
      }),
    };
    const profiles: ComponentProps<typeof PersonProfiles.Provider>["value"] = {
      friend: id => friends().get(id),
      groups: id => sharedGroups().get(id),
      open: id => {
        props.onSelectedGroupChange(undefined);
        setRequestedProfile(id);
        choose("friends");
      },
    };
    const routeControlsConversation = () => Boolean(props.onRouteChange || (layout && props.route === undefined));
    const activeConversation = createMemo(() => {
      const target = routeTarget();
      if (route().tab !== "conversations" || target?.screen !== "conversation") return routeControlsConversation() ? undefined : conversation();
      const friend = chatFriend(target.id);
      return { id: target.id, ...(friend ? { friend } : {}) };
    }, undefined, { equals: (a, b) => a?.id === b?.id });
    const openConversation = (next?: { id: string; friend?: FriendView }) => {
      if (routeControlsConversation()) select(next ? navigate({ kind: "conversation", id: next.id }) : { tab: layout?.wide() ? "friends" : "conversations" });
      else setConversation(next);
    };
    const directThread = (id: string) => view.snapshot.chat.threads
      .find(thread => thread.members.length === 1 && thread.members[0].id === id);
    const [viewingThread, setViewingThread] = createSignal<string>();
    const focused = useNotificationContext(peer.notifications, () => {
      if (!layout?.wide() && !open() || props.chat === "off") return undefined;
      return props.viewingThread ?? viewingThread();
    }, () => props.notificationFocused);
    const viewing = {
      focused,
      view(thread: string) {
        setViewingThread(thread);
        return () => { if (viewingThread() === thread) setViewingThread(undefined); };
      },
    };
    const audio = props.notifications ? undefined : createWebAudioSoundPort();
    let storage: ReturnType<typeof notificationPreferenceStorage> | undefined;
    let initial;
    if (!props.notifications && typeof window !== "undefined") {
      try {
        storage = notificationPreferenceStorage(window.localStorage, view.snapshot.self.id);
        initial = storage.load();
      } catch { log.error("notification-prefs", "notification preferences failed"); }
    }
    const notifications = props.notifications ?? createNotificationControls({
      initial, save: storage?.save, sound: audio, focused, show: props.notificationSink,
    });
    createEffect(() => notifications.presence([...friends().values()]));
    if (peer.notifications) onCleanup(peer.notifications.subscribe(notifications.notify));
    if (peer.subscribeEvents) onCleanup(peer.subscribeEvents(event => {
      if (event.type === "chat.sound") notifications.chatSound();
    }));
    onMount(() => {
      if (!audio) return;
      const remove = () => {
        window.removeEventListener("pointerdown", unlock);
        window.removeEventListener("keydown", unlock);
      };
      const unlock = () => { remove(); void audio.unlock(); };
      window.addEventListener("pointerdown", unlock);
      window.addEventListener("keydown", unlock);
      onCleanup(() => { remove(); void audio.dispose(); });
    });
    const hosted = props.conversations;
    // a function is created once here, under the panel's owner and profile context, and kept across tab switches.
    const conversations = typeof hosted === "function"
      ? <PersonProfiles.Provider value={profiles}>{untrack(hosted)}</PersonProfiles.Provider>
      : undefined;
    const tabs = createMemo(() => {
      const builtIn = panelTabs.filter(entry => entry.enabled(props, Boolean(layout)) &&
        !(layout?.leave && !entry.enabled(props, false) && props.extraTabs?.some(extra => extra.id === entry.id))
      ).map(entry => ({
        id: entry.id as string,
        builtIn: true,
        icon: "icon" in entry ? entry.icon : undefined,
        get label() { return t(entry.label); },
        get disabled() { return !layout?.wide() && route().tab !== entry.id && !entry.enabled(props, false); },
        get hidden() { return Boolean(layout?.leave && this.disabled); },
        get count() { return entry.id === "inbox" && props.inbox ? props.inbox.actionable : entry.badge(badges(), props); },
        render: () => entry.id === "inbox" && props.inbox ? <InboxList {...props.inbox} onOpen={item => {
          if (item.target) select(navigate({ kind: item.target.kind ?? item.kind, id: item.target.id }));
          else return props.inbox?.onOpen(item);
        }} /> : entry.component({
          panel: mergeProps(props, {
            notifications,
            get appDirectory() { return entry.id === "apps" ? listedApps() : entry.id === "inbox" ? inboxApps() : appDirectory(); },
          }),
          get conversations() { return conversations ?? (typeof props.conversations === "function" ? undefined : props.conversations); },
          get conversation() { return activeConversation(); },
          onConversation: openConversation,
          onOpenApp: id => select(navigate({ kind: "app", id })),
          get selectedApp() { return route().screens?.at(-1)?.id; },
          get unseen() { return waiting().some(id => !seen().has(id)); },
          markAllSeen,
          consent,
          friend: profiles.friend,
          get snapshot() { return view.snapshot; },
          friends: {
            get model() { return view.snapshot.friends; },
            get groups() { return view.snapshot.groups; },
            get limits() { return view.snapshot.limits; },
            groupApi,
            get separateGroups() { return props.groups === "tab" && !layout?.wide(); },
            get groupChatUnavailable() {
              return props.chat !== "off" && (props.chat === "tab" ? !props.conversations : !props.inlineChat);
            },
            canOpenGroupChat: id => !!props.inlineChat?.group?.[id]?.thread && (props.chat ?? "inline") === "inline",
            selectedGroupId: props.selectedGroupId,
            onSelectedGroupChange: props.onSelectedGroupChange,
            get busy() { return busy(); },
            get showUnavailable() { return props.showUnavailable; },
            addFriend: (key, intro) => run(() => peer.addFriend(key, intro), addFriendFailure),
            get openedFriend() {
              const target = routeTarget();
              return route().tab === "friends" && target?.screen === "add-friend" ? target : undefined;
            },
            onOpenedFriendClose: back,
            get inviteSource() { return props.inviteSource; },
            manage: (id, action, value) => run(() => peer.manageFriend(id, action, value)),
            get pending() { return view.snapshot.requests.outgoing.filter(request => request.status === "pending"); },
            get waiting() { return view.snapshot.waiting?.friends; },
            get resend() {
              const outbox = peer.outbox;
              return outbox ? (id: string) => run(async () => {
                const result = await outbox.retry(id);
                return result.ok ? { ok: true } : "limit" in result ? result : { ok: false, reason: "failed", detail: result.detail };
              }) : undefined;
            },
            get startConversation() {
              return props.chat === "tab" && (!props.conversations || props.onStartConversation)
                ? (id: string) => {
                  const friend = chatFriend(id);
                  if (friend && !props.conversations) openConversation({ id, friend });
                  if (!routeControlsConversation() || !friend || props.conversations) choose("conversations");
                  props.onStartConversation?.(id);
                } : undefined;
            },
            get requestedProfile() { return requestedProfile(); },
            get activeFriend() {
              const id = activeConversation()?.id;
              if (!id) return undefined;
              return chatFriend(id) ? id : view.snapshot.chat.threads.find(thread => thread.id === id && thread.members.length === 1)?.members[0]?.id;
            },
            onProfileOpened: () => setRequestedProfile(undefined),
            unreadOf: props.chat === "tab" && !props.conversations ? id => directThread(id)?.unread ?? 0 : undefined,
            mutedOf: props.chat === "tab" && !props.conversations ? id => directThread(id)?.muted ?? false : undefined,
            previewOf: props.chat === "tab" && !props.conversations ? id => directThread(id)?.lastMessage?.text : undefined,
            get apps() { return layout?.wide() ? directoryRows(listedApps()) : undefined; },
            get selectedApp() { return route().tab === "apps" ? route().screens?.at(-1)?.id : undefined; },
            onOpenApp: id => select(navigate({ kind: "app", id })),
            get appDirectory() { return profileApps(); },
            friendAppDirectory: memberApps,
            friendIdentity,
            get self() { return { id: view.snapshot.self.id, name: view.snapshot.self.name }; },
            get shareUrls() { return props.hostShareConfig?.shareUrls; },
            appsOf: id => {
              const friend = friends().get(id);
              const directory = profileApps();
              const hosted = directoryRows({ apps: memberApps.hostedBy(id) });
              const names = [...publishedApps(friend?.person), ...props.friendApps?.(id) ?? [], ...directory?.usedBy?.(id) ?? []];
              const seen = new Set<string>();
              const entries = names.flatMap(name => {
                const known = findApp(directory, name);
                const key = (known?.id ?? name).toLocaleLowerCase();
                if (seen.has(key)) return [];
                seen.add(key);
                return [known ? { app: known.name, id: known.id, icon: known.icon, description: known.description } : { app: name }];
              });
              if (!entries.length) return hosted;
              const mine = new Set([...publishedApps(view.snapshot.self),
                ...(props.apps?.apps ?? []).flatMap(app => [app.app, app.id]),
                ...(directory?.apps ?? []).filter(app => app.access === "admin" || app.access === "member").flatMap(app => [app.id, app.name]),
              ].map(name => name.toLocaleLowerCase()));
              return [...hosted, ...entries.map(entry => ({ ...entry,
                shared: mine.has(entry.app.toLocaleLowerCase()) || (entry.id !== undefined && mine.has(entry.id.toLocaleLowerCase())) }))];
            },
          },
          profile: options => <ProfileTab person={view.snapshot.self} busy={busy()} showUnavailable={props.showUnavailable}
            statusRequest={options?.statusRequest} shareUrls={props.hostShareConfig?.shareUrls}
            canEdit={Boolean(canEdit())}
            save={patch => runProfileUpdate(() => profile?.update(patch) ?? Promise.resolve({
              ok: false, reason: "not_implemented", capability: "setProfile",
            }))} />,
          run,
        }),
      }));
      const ids = new Set([...builtIn.map(entry => entry.id), "requests", "profile"]);
      for (const extra of props.extraTabs ?? []) {
        if (!extra.id || /\s/.test(extra.id) || ids.has(extra.id)) {
          throw new Error(`invalid or duplicate social panel tab id: ${extra.id}`);
        }
        ids.add(extra.id);
        builtIn.push({ id: extra.id, builtIn: false, icon: undefined, get label() { return extra.label; }, disabled: false, hidden: false, count: 0, render: () => extra.content });
      }
      return builtIn;
    });
    // the wide sidebar shows either the social sections or the settings list; notifications only take the pane.
    const [sidebar, setSidebar] = createSignal<"social" | "settings">("social");
    createEffect(() => {
      const tab = selected();
      if (tab === "settings") setSidebar("settings");
      else if (tab !== "inbox") setSidebar("social");
    });
    const unlistedThreads = createMemo(() => view.snapshot.chat.threads.filter(thread => !threadFriend(thread, id => friends().get(id))));
    const sidebarSection = (id: string) => {
      if (id === "inbox") return selected() === id;
      if (sidebar() === "settings") return id === "settings";
      if (layout?.leave && tabs().find(entry => entry.id === id)?.builtIn === false) return true;
      if (id === "settings" || id === "groups" || id === "apps") return false;
      if (id === "conversations") return Boolean(props.conversations) || unlistedThreads().length > 0;
      return true;
    };
    let socialRoute: SocialPanelRoute = { tab: "friends" };
    let beforeInbox: SocialPanelRoute = { tab: "friends" };
    const rememberSocial = () => {
      if (sidebar() === "social") socialRoute = selected() === "inbox" ? beforeInbox : route();
    };
    const toggleUtility = (id: string) => {
      if (id === "inbox") {
        if (selected() === "inbox") select(beforeInbox);
        else {
          beforeInbox = route();
          choose("inbox");
        }
      } else if (sidebar() === "settings") select(socialRoute);
      else {
        rememberSocial();
        choose("settings");
      }
    };
    const [profileRequest, setProfileRequest] = createSignal<{ status: boolean }>();
    const openProfile = (status = false) => {
      rememberSocial();
      if (selected() !== "settings" || destination()) choose("settings");
      setProfileRequest({ status });
    };
    const [head, setHead] = createSignal<HTMLElement>();
    const showExpand = () => !layout?.wide() && layout?.canExpand?.();
    const workspaceControls = () => layout && (!layout.leave || layout.wide());
    const self = () => view.snapshot.self;
    const selfLine = () => statusLineText(self()) || self().bio || self().description;
    // when the tab labels do not fit, the notifications and settings tabs show their icons instead.
    const [compact, setCompact] = createSignal(false);
    let section: HTMLElement | undefined;
    let fullWidth = 0;
    const measure = () => {
      const list = section?.querySelector<HTMLElement>('[role="tablist"]');
      const viewport = list?.parentElement;
      if (!list || !viewport) return;
      if (!compact()) {
        fullWidth = list.scrollWidth;
        if (fullWidth > viewport.clientWidth + 1) setCompact(true);
      } else if (viewport.clientWidth >= fullWidth) setCompact(false);
    };
    const observeWidth = (element: HTMLElement) => {
      section = element;
      if (typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(measure);
      observer.observe(element);
      onCleanup(() => observer.disconnect());
    };
    // measure with full labels when the visible tabs, counts or space for the strip change.
    createEffect(on([showExpand, () => tabs().filter(entry => !entry.hidden).map(entry => `${entry.label}:${entry.count}`).join()], () => {
      if (!compact()) queueMicrotask(measure);
      else { setCompact(false); queueMicrotask(measure); }
    }, { defer: true }));
    const selected = () => tabs().some(entry => entry.id === route().tab) ? route().tab : "friends";
    const destination = () => {
      const target = routeTarget();
      return selected() === route().tab && target?.screen !== "conversation" && target?.screen !== "add-friend" ? target : undefined;
    };
    createEffect(() => { if (props.route === undefined && selected() !== route().tab) choose(selected()); });
    createEffect(on([destination, open], ([target, visible], previous) => {
      if (!visible || (!target && !previous?.[0]) || (target && layout?.wide())) return;
      queueMicrotask(() => {
        if (!open() || destination() !== target) return;
        const tab = section?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
        const panel = section?.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])');
        (target ? panel?.querySelector<HTMLElement>("[data-screen-body], .hx-app-detail__back") ?? tab : tab)?.focus();
      });
    }));
    return (
      <div ref={element => { panelRoot = element; }} class="hx-social-panel-root">
        <div class={workspaceControls() ? "hx-workspace__controls" : undefined}
          style={workspaceControls() ? undefined : "display: contents;"}>
        <PanelToolbar me={view.snapshot.self} presence={view.snapshot.connection} requestCount={0}
          badgeMax={view.snapshot.limits?.effective.notificationDisplay}
          notificationCount={layout?.wide() ? undefined : tabs().reduce((sum, entry) => sum + entry.count, 0)}
          open={layout?.wide() ? undefined : open()} onToggle={() => layout?.wide() ? openProfile() : setOpen(!open())}
          label={layout?.wide() ? t("profile-view-title") : undefined}
          ariaControls={layout?.wide() ? undefined : flyoutId} />
        <Show when={layout?.wide()}>
          <div class="hx-workspace__me">
            <span class="hx-workspace__me-name">{self().name}</span>
            <Show when={canEdit()} fallback={<Show when={selfLine()}>{line => <span class="hx-workspace__me-line">{line()}</span>}</Show>}>
              <Button variant="ghost" class="hx-workspace__me-line" onClick={() => openProfile(true)}
                aria-label={selfLine() ? `${t("profile-status-edit")}: ${selfLine()}` : undefined}>
                {selfLine() || t("profile-status-edit")}
              </Button>
            </Show>
          </div>
          <For each={tabs().filter(entry => entry.id === "inbox" || entry.id === "settings")}>{entry =>
            <BadgeCount count={entry.count} max={view.snapshot.limits?.effective.notificationDisplay}>
              <IconButton icon={entry.icon!} label={entry.label}
                aria-pressed={entry.id === "settings" ? sidebar() === "settings" : selected() === entry.id}
                data-workspace-utility={entry.id} onClick={() => toggleUtility(entry.id)} />
            </BadgeCount>
          }</For>
          <Show when={layout?.leave}>{leave =>
            <IconButton icon="contract" label={t("panel-workspace-leave")} title={t("panel-workspace-leave")} onClick={leave()} />
          }</Show>
        </Show>
        </div>
        <Dynamic component={props.Flyout ?? SocialPanelFlyout} open={open()} onClose={close}
          anchor={panelRoot?.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]') ?? undefined} id={flyoutId}
          ariaLabel={label()} dismissOnClickOutside={props.dismissOnClickOutside}>
          <section class="hx-panel-popover hx-social-panel" aria-label={label()} ref={observeWidth}
            data-compact={compact() ? "" : undefined}>
            <Show when={layout?.wide()}>
              <div class="hx-workspace__head" ref={setHead} hidden={sidebar() === "settings"} />
            </Show>
            <NotificationThread.Provider value={viewing}><PersonProfiles.Provider value={profiles}>
              <TabBar label={t("panel-tabs")} tabs={tabs()} selected={selected()} onSelect={choose}
                badgeMax={view.snapshot.limits?.effective.notificationDisplay} grouped={layout?.wide()}
                end={showExpand() ?
                  <IconButton icon="expand" label={t("panel-workspace-expand")} title={t("panel-workspace-expand")}
                    aria-haspopup="dialog" onClick={layout?.expand} /> : undefined}
                showSection={sidebarSection}>{id => {
                const target = () => id === selected() && destination();
                const list = () => tabs().find(entry => entry.id === id)?.render();
                const scoped = layout && { ...layout, head, active: () => id === selected(), openProfile,
                  profileRequest, onProfileRequestHandled: () => setProfileRequest(undefined),
                  activate: () => { if (layout.wide() && (id !== selected() || destination())) choose(id); } };
                const content = () => <div class="hx-panel-popover__body">
                  <Show when={layout?.wide() && (id === "groups" || id === "apps" || id === "conversations")}>
                    <h2 class="hx-workspace__section-heading">{tabs().find(entry => entry.id === id)?.label}</h2>
                  </Show>
                  <Show when={failed() && (!layout?.wide() || id === selected())}><p role="alert">{failure() ?? t("panel-command-failed")}</p></Show>
                  <Show when={layout} fallback={<Show when={!target()}>{list()}</Show>}>
                    <div class="hx-workspace__tab-list" hidden={Boolean(target() && !layout?.wide())}>
                      {id === "inbox" ? <Show when={!target()}><WorkspaceDetail>{list()}</WorkspaceDetail></Show> : list()}
                    </div>
                  </Show>
                  <Show when={target()} keyed>
                    {target => <WorkspaceDetail><PanelDestination panel={mergeProps(props, {
                      get appDirectory() { return target.screen === "app" ? appActions(target.id) : appDirectory(); },
                    })} target={target} groups={groupApi}
                      invites={view.snapshot.groups.invites} friends={appFriends()} friendIdentity={friendIdentity} self={view.snapshot.self} onBack={back} consent={consent} /></WorkspaceDetail>}
                  </Show>
                </div>
                return scoped ? <WorkspaceLayout.Provider value={scoped}>{content()}</WorkspaceLayout.Provider> : content();
              }}</TabBar>
            </PersonProfiles.Provider></NotificationThread.Provider>
          </section>
        </Dynamic>
      </div>
    );
  }

  return (
    <Show when={!snapshot.error} fallback={<p role="alert">{t("panel-load-failed")}</p>}>
      <Show when={snapshot.latest} fallback={<LoadingTrigger />}>
        {view => <PanelView snapshot={view()} />}
      </Show>
    </Show>
  );
}
