import { createResource, createSignal, createUniqueId, Match, onCleanup, onMount, Show, Switch, type JSX } from "solid-js";
import { Dynamic } from "solid-js/web";
import type { Peer, PeerResult, PeerSnapshot } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import type { PersonView } from "../../../panel/view-models/add-friend.js";
import { useT } from "../i18n/context.jsx";
import { PanelPopover } from "../panel-shell/panel-popover.jsx";
import { PanelToolbar } from "../panel-shell/panel-toolbar.jsx";
import { RequestList } from "../requests/request-list.jsx";
import { FriendsTab } from "./friends-tab.jsx";
import { ProfileTab } from "./profile-tab.jsx";
import { SettingsTab } from "./settings-tab.jsx";
import type { SecurityDevicesSectionProps } from "../devices/security-devices.js";

const requestActions = ["accept", "decline", "block"] as const;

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
  requestCount: number;
  open: boolean;
  onToggle: () => void;
  ariaControls: string;
  extra?: JSX.Element;
}

export function SocialPanelTrigger(props: SocialPanelTriggerProps) {
  return <PanelToolbar me={props.me} presence={props.connection} requestCount={props.requestCount}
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
    const outside = (event: PointerEvent) => {
      if (props.dismissOnClickOutside !== false && props.open && root && event.target instanceof Node &&
        !root.contains(event.target) && !props.anchor?.contains(event.target)) props.onClose();
    };
    const escape = (event: KeyboardEvent) => {
      if (props.open && event.key === "Escape") {
        event.preventDefault();
        props.onClose();
      }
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

export interface SocialPanelProps {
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
 */
export function SocialPanel(props: SocialPanelProps) {
  const [friendsView, setFriendsView] = createSignal<"friends" | "groups">("friends");
  const [selectedGroupId, setSelectedGroupId] = createSignal<string>();
  return <Show keyed when={props.peer}>{peer => <ConnectedPanel {...props} peer={peer}
    friendsView={friendsView} onFriendsViewChange={setFriendsView}
    selectedGroupId={selectedGroupId} onSelectedGroupChange={setSelectedGroupId} />}</Show>;
}

function ConnectedPanel(props: SocialPanelProps & {
  friendsView: () => "friends" | "groups";
  onFriendsViewChange: (view: "friends" | "groups") => void;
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
  const [tab, select] = createSignal<string>("friends");
  const [adding, setAdding] = createSignal(false);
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
    setAdding(false);
    setFailed(false);
    select(next);
  };
  const tabs = () => {
    const extras = props.extraTabs ?? [];
    const ids = new Set(["friends", "requests", "profile", "settings"]);
    for (const extra of extras) {
      if (!extra.id || /\s/.test(extra.id) || ids.has(extra.id)) {
        throw new Error(`invalid or duplicate social panel tab id: ${extra.id}`);
      }
      ids.add(extra.id);
    }
    return [
      { id: "friends", label: t("friends-list-title") },
      { id: "requests", label: t("requests-list-title") },
      ...extras,
      { id: "profile", label: t("profile-view-title") },
      { id: "settings", label: t("settings-title") },
    ];
  };
  // the view is an accessor, so a new snapshot updates the open tab instead of remounting it (and losing its screen).
  const panelBody = (view: () => PeerSnapshot, peer: Peer | RemotePeer) => (
    <>
      <Show when={failed()}><p role="alert">{t("panel-command-failed")}</p></Show>
      <Switch>
        <Match when={tab() === "friends"}>
          <FriendsTab model={view().friends} groups={view().groups} groupApi={groupApi}
            view={props.friendsView} onViewChange={props.onFriendsViewChange}
            selectedGroupId={props.selectedGroupId} onSelectedGroupChange={props.onSelectedGroupChange}
            adding={adding()} busy={busy()} onBack={() => setAdding(false)}
            showUnavailable={props.showUnavailable}
            addFriend={(key, intro) => run(() => peer.addFriend(key, intro))}
            manage={(personId, action, value) => run(() => peer.manageFriend(personId, action, value))} />
        </Match>
        <Match when={tab() === "requests"}>
          <RequestList model={view().requests} actions={requestActions} onAction={busy() ? undefined :
            (action, id) => { void run(() => peer.respondToRequest(id, action)); }} />
        </Match>
        <Match when={tab() === "profile"}>
          <ProfileTab person={view().self} busy={busy()} showUnavailable={props.showUnavailable}
            canEdit={profile !== undefined && "capabilities" in peer && peer.capabilities().has("setProfile")}
            save={patch => runProfileUpdate(() => profile?.update(patch) ?? Promise.resolve({
              ok: false, reason: "not_implemented", capability: "setProfile",
            }))} />
        </Match>
        <Match when={tab() === "settings"}>
          <SettingsTab view={view()} onLinkDevice={props.onLinkDevice} security={props.security}
            setAudience={value => { void run(() => peer.setPresenceAudience(value)); }}
            setReachability={value => { void run(() => peer.setReachability(value)); }} />
        </Match>
        <Match when={props.extraTabs?.some(item => item.id === tab())}>
          <>{props.extraTabs?.find(item => item.id === tab())?.content}</>
        </Match>
      </Switch>
    </>
  );

  return (
    <Show when={!snapshot.error} fallback={<p role="alert">{t("panel-load-failed")}</p>}>
      <Show when={snapshot.latest} fallback={<p role="status">{t("panel-loading")}</p>}>{view => (
        <div ref={element => { panelRoot = element; }} class="hx-social-panel-root">
          <SocialPanelTrigger me={view().self} connection={view().connection}
            requestCount={view().requests.pendingCount + (groupApi ? view().groups.invites.length : 0)}
            open={open()} onToggle={() => setOpen(!open())} ariaControls={flyoutId} />
          {props.Flyout
            ? (
              <Dynamic
                component={props.Flyout}
                open={open()}
                onClose={close}
                anchor={panelRoot?.querySelector<HTMLButtonElement>("button") ?? undefined}
                id={flyoutId}
              >
                <PanelPopover class="hx-social-panel" ariaLabel={t("panel-region", { name: view().self.name })}
                  tabs={tabs()} selected={tab()} onSelect={choose}
                  primaryAction={tab() === "friends" && !adding() ? (
                    <button type="button" class="hx-button hx-button--primary"
                      data-tour="add-friend"
                      onClick={() => setAdding(true)}>{t("friends-add-title")}</button>
                  ) : undefined}>
                  {panelBody(view, props.peer)}
                </PanelPopover>
              </Dynamic>
            )
            : <SocialPanelFlyout open={open()} onClose={close} anchor={panelRoot?.querySelector<HTMLButtonElement>("button") ?? undefined}
              id={flyoutId} ariaLabel={t("panel-region", { name: view().self.name })}
              dismissOnClickOutside={props.dismissOnClickOutside}>
              <PanelPopover class="hx-social-panel" ariaLabel={t("panel-region", { name: view().self.name })}
                tabs={tabs()} selected={tab()} onSelect={choose}
            primaryAction={tab() === "friends" && !adding() ? (
              <button type="button" class="hx-button hx-button--primary"
                data-tour="add-friend"
                onClick={() => setAdding(true)}>{t("friends-add-title")}</button>
            ) : undefined}>
                {panelBody(view, props.peer)}
              </PanelPopover>
            </SocialPanelFlyout>}
        </div>
      )}</Show>
    </Show>
  );
}
