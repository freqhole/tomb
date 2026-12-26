import { createEffect, createMemo, on, untrack, createResource, createSignal, createUniqueId, onCleanup, onMount, Show, type ComponentProps, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { Peer, PeerFailure, PeerResult, PeerSnapshot } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import type { FriendView } from "../../../panel/view-models/friend-list.js";
import { useT } from "../i18n/context.jsx";
import { findApp } from "../apps/app-directory.js";
import type { SecurityDevicesSectionProps } from "../devices/security-devices.jsx";
import { InboxList } from "../inbox/inbox-list.jsx";
import { PanelToolbar } from "../panel-shell/panel-toolbar.jsx";
import { TabBar } from "../patterns/tab-bar/index.jsx";
import { PersonProfiles, sharedGroupNames } from "../people/person-profile-ref.jsx";
import { PanelDestination, type PanelDestinations } from "./destination.jsx";
import { ProfileTab } from "./profile-tab.jsx";
import { navigate, type SocialPanelRoute } from "./route.js";
import { panelTabs, panelUnreadMessages, type SocialPanelConfig } from "./tabs.jsx";
import { Loading } from "../primitives/loading/index.jsx";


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
      if (props.dismissOnClickOutside !== false && props.open && root && event.target instanceof Node &&
        !root.contains(event.target) && !toolbar()?.contains(event.target) &&
        !props.anchor?.contains(event.target) && !ownsOverlay(event.target)) props.onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (props.open && event.key === "Escape") queueMicrotask(() => {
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
  onLinkDevice?: () => void;
  security?: SecurityDevicesSectionProps;
  /** the host owns this route when supplied, including back and tab changes. */
  route?: SocialPanelRoute;
  onRouteChange?: (route: SocialPanelRoute) => void;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  showUnavailable?: boolean;
  dismissOnClickOutside?: boolean;
  Flyout?: (props: SocialPanelFlyoutRenderProps) => JSX.Element;
  /** host-provided sections; ids must be unique, nonempty, and contain no whitespace. */
  extraTabs?: readonly { id: string; label: string; content: JSX.Element }[];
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
  return <Show keyed when={props.peer}>{peer => <ConnectedPanel {...props} peer={peer}
    selectedGroupId={selectedGroupId} onSelectedGroupChange={setSelectedGroupId} />}</Show>;
}

function ConnectedPanel(props: SocialPanelProps & {
  selectedGroupId: () => string | undefined;
  onSelectedGroupChange: (id: string | undefined) => void;
}) {
  const t = useT();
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
  const [snapshot] = createResource(revision, () => props.peer.snapshot());
  createEffect(on(open, visible => { if (visible) refresh(value => value + 1); }, { defer: true }));
  const [localRoute, setLocalRoute] = createSignal<SocialPanelRoute>({ tab: "friends" });
  const route = () => props.route ?? localRoute();
  const select = (next: SocialPanelRoute) => {
    setFailed(false);
    if (props.route === undefined) setLocalRoute(next);
    props.onRouteChange?.(next);
  };
  const choose = (tab: string) => select({ tab });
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
      console.error("social panel command refused", result);
      setFailure(explain?.(result));
    } catch (error) {
      console.error("social panel command failed", error);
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
        console.error("social panel profile update failed", result);
        setFailed(true);
      }
      return result;
    } catch (error) {
      console.error("social panel profile update failed", error);
      setFailed(true);
      return { ok: false, reason: "failed", detail: String(error) };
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
    const sharedGroups = createMemo(() => sharedGroupNames(view.snapshot.groups));
    const label = () => t("panel-region", { name: view.snapshot.self.name });
    const badges = createMemo(() => ({
      requests: view.snapshot.requests,
      groups: view.snapshot.groups,
      unreadMessages: panelUnreadMessages(props, view.snapshot.chat.unreadTotal),
      unreadShares: props.shares?.shares.filter(share => share.unread).length ?? 0,
      appKnocks: (props.appDirectory?.apps ?? []).reduce((sum, app) => sum + (app.access === "admin" ? app.knocks?.length ?? 0 : 0), 0),
      protection: props.security?.protection,
    }));
    const profiles: ComponentProps<typeof PersonProfiles.Provider>["value"] = {
      friend: id => friends().get(id),
      groups: id => sharedGroups().get(id),
      open: id => {
        props.onSelectedGroupChange(undefined);
        setRequestedProfile(id);
        choose("friends");
      },
    };
    const hosted = props.conversations;
    // a function is created once here, under the panel's owner and profile context, and kept across tab switches.
    const conversations = typeof hosted === "function"
      ? <PersonProfiles.Provider value={profiles}>{untrack(hosted)}</PersonProfiles.Provider>
      : undefined;
    const tabs = createMemo(() => {
      const builtIn = panelTabs.filter(entry => entry.enabled(props)).map(entry => ({
        id: entry.id as string,
        icon: "icon" in entry ? entry.icon : undefined,
        get label() { return t(entry.label); },
        get count() { return entry.id === "inbox" && props.inbox ? props.inbox.actionable : entry.badge(badges(), props); },
        render: () => entry.id === "inbox" && props.inbox ? <InboxList {...props.inbox} onOpen={item => {
          if (item.target) select(navigate({ kind: item.target.kind ?? item.kind, id: item.target.id }));
          else return props.inbox?.onOpen(item);
        }} /> : entry.component({
          panel: props,
          get conversations() { return conversations ?? (typeof props.conversations === "function" ? undefined : props.conversations); },
          get conversation() { return conversation(); },
          onConversation: setConversation,
          friend: profiles.friend,
          get snapshot() { return view.snapshot; },
          friends: {
            get model() { return view.snapshot.friends; },
            get groups() { return view.snapshot.groups; },
            get limits() { return view.snapshot.limits; },
            groupApi,
            get separateGroups() { return props.groups === "tab"; },
            get groupChatUnavailable() {
              return props.chat !== "off" && (props.chat === "tab" ? !props.conversations : !props.inlineChat);
            },
            canOpenGroupChat: id => !!props.inlineChat?.group?.[id]?.thread && (props.chat ?? "inline") === "inline",
            selectedGroupId: props.selectedGroupId,
            onSelectedGroupChange: props.onSelectedGroupChange,
            get busy() { return busy(); },
            get showUnavailable() { return props.showUnavailable; },
            addFriend: (key, intro) => run(() => peer.addFriend(key, intro), addFriendFailure),
            manage: (id, action, value) => run(() => peer.manageFriend(id, action, value)),
            get startConversation() {
              return props.chat === "tab" && (!props.conversations || props.onStartConversation)
                ? (id: string) => {
                  const friend = friends().get(id);
                  if (friend) setConversation({ id, friend });
                  choose("conversations");
                  props.onStartConversation?.(id);
                } : undefined;
            },
            get requestedProfile() { return requestedProfile(); },
            onProfileOpened: () => setRequestedProfile(undefined),
            get appDirectory() { return props.appDirectory; },
            get self() { return { id: view.snapshot.self.id, name: view.snapshot.self.name }; },
            appsOf: id => {
              const friend = friends().get(id);
              const directory = props.appDirectory;
              const names = [...publishedApps(friend?.person), ...props.friendApps?.(id) ?? [], ...directory?.usedBy?.(id) ?? []];
              const seen = new Set<string>();
              const entries = names.flatMap(name => {
                const known = findApp(directory, name);
                const key = (known?.id ?? name).toLocaleLowerCase();
                if (seen.has(key)) return [];
                seen.add(key);
                return [known ? { app: known.name, id: known.id, icon: known.icon, description: known.description } : { app: name }];
              });
              if (!entries.length) return undefined;
              const mine = new Set([...publishedApps(view.snapshot.self),
                ...(props.apps?.apps ?? []).flatMap(app => [app.app, app.id]),
                ...(directory?.apps ?? []).filter(app => app.access === "admin" || app.access === "member").flatMap(app => [app.id, app.name]),
              ].map(name => name.toLocaleLowerCase()));
              return entries.map(entry => ({ ...entry,
                shared: mine.has(entry.app.toLocaleLowerCase()) || (entry.id !== undefined && mine.has(entry.id.toLocaleLowerCase())) }));
            },
          },
          profile: () => <ProfileTab person={view.snapshot.self} busy={busy()} showUnavailable={props.showUnavailable}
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
        builtIn.push({ id: extra.id, icon: undefined, get label() { return extra.label; }, count: 0, render: () => extra.content });
      }
      return builtIn;
    });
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
    // labels and counts change the width the full labels need, so measure again with them shown.
    createEffect(on(() => tabs().map(entry => `${entry.label}:${entry.count}`).join(), () => {
      if (!compact()) queueMicrotask(measure);
      else { setCompact(false); queueMicrotask(measure); }
    }, { defer: true }));
    const selected = () => tabs().some(entry => entry.id === route().tab) ? route().tab : "friends";
    const destination = () => selected() === route().tab ? route().screens?.at(-1) : undefined;
    createEffect(() => { if (props.route === undefined && selected() !== route().tab) choose(selected()); });
    createEffect(on([destination, open], ([target, visible], previous) => {
      if (!visible || (!target && !previous?.[0])) return;
      queueMicrotask(() => {
        if (!open() || destination() !== target) return;
        const tab = section?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
        const panel = section?.querySelector<HTMLElement>('[role="tabpanel"]:not([hidden])');
        (target ? panel?.querySelector<HTMLElement>("[data-screen-body], .hx-app-detail__back") ?? tab : tab)?.focus();
      });
    }));
    return (
      <div ref={element => { panelRoot = element; }} class="hx-social-panel-root">
        <SocialPanelTrigger me={view.snapshot.self} connection={view.snapshot.connection}
          badgeMax={view.snapshot.limits?.effective.notificationDisplay}
          notificationCount={tabs().reduce((sum, entry) => sum + entry.count, 0)}
          open={open()} onToggle={() => setOpen(!open())} ariaControls={flyoutId} />
        <Dynamic component={props.Flyout ?? SocialPanelFlyout} open={open()} onClose={close}
          anchor={panelRoot?.querySelector<HTMLButtonElement>('[data-tour="panel-trigger"]') ?? undefined} id={flyoutId}
          ariaLabel={label()} dismissOnClickOutside={props.dismissOnClickOutside}>
          <section class="hx-panel-popover hx-social-panel" aria-label={label()} ref={observeWidth}
            data-compact={compact() ? "" : undefined}>
            <PersonProfiles.Provider value={profiles}>
              <TabBar label={t("panel-tabs")} tabs={tabs()} selected={selected()} onSelect={choose}
                badgeMax={view.snapshot.limits?.effective.notificationDisplay}>{id =>
                <div class="hx-panel-popover__body">
                  <Show when={failed()}><p role="alert">{failure() ?? t("panel-command-failed")}</p></Show>
                  <Show when={id === selected() && destination()} keyed fallback={tabs().find(entry => entry.id === id)?.render()}>
                    {target => <PanelDestination panel={props} target={target} groups={groupApi}
                      invites={view.snapshot.groups.invites} self={view.snapshot.self} onBack={back} />}
                  </Show>
                </div>
              }</TabBar>
            </PersonProfiles.Provider>
          </section>
        </Dynamic>
      </div>
    );
  }

  return (
    <Show when={!snapshot.error} fallback={<p role="alert">{t("panel-load-failed")}</p>}>
      <Show when={snapshot.latest} fallback={<Loading variant="skeleton" rows={5} />}>
        {view => <PanelView snapshot={view()} />}
      </Show>
    </Show>
  );
}
