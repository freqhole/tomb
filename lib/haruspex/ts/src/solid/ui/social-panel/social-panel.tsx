import { createEffect, createMemo, on, untrack, createResource, createSignal, createUniqueId, onCleanup, onMount, Show, type ComponentProps, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { Peer, PeerResult, PeerSnapshot } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { useT } from "../i18n/context.jsx";
import { findApp } from "../apps/app-directory.js";
import { PanelToolbar } from "../panel-shell/panel-toolbar.jsx";
import { TabBar } from "../patterns/tab-bar/index.jsx";
import { PersonProfiles, sharedGroupNames } from "../people/person-profile-ref.jsx";
import { ProfileTab } from "./profile-tab.jsx";
import { panelTabs, panelUnreadMessages, type SocialPanelConfig } from "./tabs.jsx";


// PROFILE_PRESENTATION_NAMESPACE, written out so the core UI chunk stays free of zod.
const PRESENTATION_NAMESPACE = "presentation";

/** the app namespaces a person shows on their profile, which name the apps they use. */
const publishedApps = (person: PersonView | undefined) =>
  Object.keys(person?.ext ?? {}).filter(namespace => namespace !== PRESENTATION_NAMESPACE);
import type { SecurityDevicesSectionProps } from "../devices/security-devices.js";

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
  open: boolean;
  onToggle: () => void;
  ariaControls: string;
  extra?: JSX.Element;
}

export function SocialPanelTrigger(props: SocialPanelTriggerProps) {
  return <PanelToolbar me={props.me} presence={props.connection} requestCount={props.requestCount ?? 0}
    notificationCount={props.notificationCount}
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
    const ownsOverlay = (target: EventTarget | null) => {
      const overlay = target instanceof Element && target.closest<HTMLElement>('[data-hx-pattern="menu"], [data-hx-pattern="hover-card"]');
      // a combobox controls the listbox inside its overlay rather than the overlay itself.
      return Boolean(overlay && Array.from(root?.querySelectorAll("[aria-controls]") ?? []).some(trigger => {
        const controlled = document.getElementById(trigger.getAttribute("aria-controls") ?? "");
        return controlled !== null && overlay.contains(controlled);
      }));
    };
    const outside = (event: PointerEvent) => {
      if (props.dismissOnClickOutside !== false && props.open && root && event.target instanceof Node &&
        !root.contains(event.target) && !props.anchor?.contains(event.target) && !ownsOverlay(event.target)) props.onClose();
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

export interface SocialPanelProps extends SocialPanelConfig {
  peer: Peer | RemotePeer;
  onLinkDevice?: () => void;
  security?: SecurityDevicesSectionProps;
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
    queueMicrotask(() => panelRoot?.querySelector<HTMLButtonElement>("button")?.focus());
  };
  const [revision, refresh] = createSignal(0);
  const [snapshot] = createResource(revision, () => props.peer.snapshot());
  const [tab, select] = createSignal("friends");
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const profile = "profile" in props.peer ? props.peer.profile : undefined;
  const groupApi = "groups" in props.peer ? props.peer.groups : undefined;
  onCleanup(props.peer.subscribe(() => refresh(value => value + 1)));

  const run = async (command: () => Promise<PeerResult>) => {
    if (busy()) return false;
    setBusy(true);
    setFailed(false);
    try {
      const result = await command();
      if (result.ok) return true;
      console.error("social panel command refused", result);
    } catch (error) {
      console.error("social panel command failed", error);
    } finally {
      setBusy(false);
    }
    setFailed(true);
    return false;
  };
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
  const choose = (next: string) => {
    setFailed(false);
    select(next);
  };
  function PanelView(view: { snapshot: PeerSnapshot }) {
    const peer = props.peer;
    const [requestedProfile, setRequestedProfile] = createSignal<string>();
    const friends = createMemo(() => new Map(view.snapshot.friends.groups
      .flatMap(group => group.friends.map(friend => [friend.person.id, friend] as const))));
    const sharedGroups = createMemo(() => sharedGroupNames(view.snapshot.groups));
    const label = () => t("panel-region", { name: view.snapshot.self.name });
    const badges = createMemo(() => ({
      requests: view.snapshot.requests,
      groups: view.snapshot.groups,
      unreadMessages: panelUnreadMessages(props),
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
        get count() { return entry.badge(badges()); },
        render: () => entry.component({
          panel: props,
          get conversations() { return conversations ?? (typeof props.conversations === "function" ? undefined : props.conversations); },
          get snapshot() { return view.snapshot; },
          friends: {
            get model() { return view.snapshot.friends; },
            get groups() { return view.snapshot.groups; },
            groupApi,
            get separateGroups() { return props.groups === "tab"; },
            selectedGroupId: props.selectedGroupId,
            onSelectedGroupChange: props.onSelectedGroupChange,
            get busy() { return busy(); },
            get showUnavailable() { return props.showUnavailable; },
            addFriend: (key, intro) => run(() => peer.addFriend(key, intro)),
            manage: (id, action, value) => run(() => peer.manageFriend(id, action, value)),
            get startConversation() {
              const start = props.chat === "tab" ? props.onStartConversation : undefined;
              return start && ((id: string) => { choose("conversations"); start(id); });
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
            canEdit={profile !== undefined && "capabilities" in peer && peer.capabilities().has("setProfile")}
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
    const selected = () => tabs().some(entry => entry.id === tab()) ? tab() : "friends";
    createEffect(() => { if (selected() !== tab()) choose(selected()); });
    return (
      <div ref={element => { panelRoot = element; }} class="hx-social-panel-root">
        <SocialPanelTrigger me={view.snapshot.self} connection={view.snapshot.connection}
          notificationCount={tabs().reduce((sum, entry) => sum + entry.count, 0)}
          open={open()} onToggle={() => setOpen(!open())} ariaControls={flyoutId} />
        <Dynamic component={props.Flyout ?? SocialPanelFlyout} open={open()} onClose={close}
          anchor={panelRoot?.querySelector<HTMLButtonElement>("button") ?? undefined} id={flyoutId}
          ariaLabel={label()} dismissOnClickOutside={props.dismissOnClickOutside}>
          <section class="hx-panel-popover hx-social-panel" aria-label={label()} ref={observeWidth}
            data-compact={compact() ? "" : undefined}>
            <PersonProfiles.Provider value={profiles}>
              <TabBar label={t("panel-tabs")} tabs={tabs()} selected={selected()} onSelect={choose}>{id =>
                <div class="hx-panel-popover__body">
                  <Show when={failed()}><p role="alert">{t("panel-command-failed")}</p></Show>
                  {tabs().find(entry => entry.id === id)?.render()}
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
      <Show when={snapshot.latest} fallback={<p role="status">{t("panel-loading")}</p>}>
        {view => <PanelView snapshot={view()} />}
      </Show>
    </Show>
  );
}
