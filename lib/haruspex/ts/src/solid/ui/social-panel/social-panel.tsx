import { createResource, createSignal, Match, onCleanup, Show, Switch } from "solid-js";
import type { Peer, PeerResult } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import { useT } from "../i18n/context.jsx";
import { PanelPopover, type PanelTab } from "../panel-shell/panel-popover.jsx";
import { PanelToolbar } from "../panel-shell/panel-toolbar.jsx";
import { RequestList } from "../requests/request-list.jsx";
import { FriendsTab } from "./friends-tab.jsx";
import { ProfileTab } from "./profile-tab.jsx";
import { SettingsTab } from "./settings-tab.jsx";

const requestActions = ["accept", "decline", "block"] as const;

export interface SocialPanelProps {
  peer: Peer | RemotePeer;
  onLinkDevice?: () => void;
}

export function SocialPanel(props: SocialPanelProps) {
  return <Show keyed when={props.peer}>{peer => <ConnectedPanel peer={peer} onLinkDevice={props.onLinkDevice} />}</Show>;
}

function ConnectedPanel(props: SocialPanelProps) {
  const t = useT();
  const [revision, refresh] = createSignal(0);
  const [snapshot] = createResource(revision, () => props.peer.snapshot());
  const [tab, select] = createSignal<PanelTab>("friends");
  const [adding, setAdding] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [failed, setFailed] = createSignal(false);
  const profile = "profile" in props.peer ? props.peer.profile : undefined;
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
  const choose = (next: PanelTab) => {
    setAdding(false);
    setFailed(false);
    select(next);
  };
  const tabs = [
    { id: "friends", label: t("friends-list-title") },
    { id: "requests", label: t("requests-list-title") },
    { id: "profile", label: t("profile-view-title") },
    { id: "settings", label: t("settings-title") },
  ] as const;

  return (
    <Show when={!snapshot.error} fallback={<p role="alert">{t("panel-load-failed")}</p>}>
      <Show when={snapshot.latest} fallback={<p role="status">{t("panel-loading")}</p>}>{view => (
        <>
          <PanelToolbar me={view().self} presence="unknown" requestCount={view().requests.pendingCount}
            active={tab() === "requests" ? "requests" : tab() === "profile" ? "profile" : undefined}
            onRequests={() => choose("requests")} onProfile={() => choose("profile")} />
          <PanelPopover class="hx-social-panel" ariaLabel={t("panel-region", { name: view().self.name })}
            tabs={tabs} selected={tab()} onSelect={choose}
            primaryAction={tab() === "friends" && !adding() ? (
              <button type="button" class="hx-button hx-button--primary" onClick={() => setAdding(true)}>{t("friends-add-title")}</button>
            ) : undefined}>
            <Show when={failed()}><p role="alert">{t("panel-command-failed")}</p></Show>
            <Switch>
              <Match when={tab() === "friends"}>
                <FriendsTab model={view().friends} adding={adding()} busy={busy()} onBack={() => setAdding(false)}
                  addFriend={(key, intro) => run(() => props.peer.addFriend(key, intro))} />
              </Match>
              <Match when={tab() === "requests"}>
                <RequestList model={view().requests} actions={requestActions} onAction={busy() ? undefined :
                  (action, id) => { void run(() => props.peer.respondToRequest(id, action)); }} />
              </Match>
              <Match when={tab() === "profile"}>
                <ProfileTab person={view().self} busy={busy()}
                  canEdit={profile !== undefined && "capabilities" in props.peer && props.peer.capabilities().has("setProfile")}
                  save={patch => run(() => profile?.update(patch) ?? Promise.resolve({
                    ok: false, reason: "not_implemented", capability: "setProfile",
                  }))} />
              </Match>
              <Match when={tab() === "settings"}>
                <SettingsTab view={view()} onLinkDevice={props.onLinkDevice}
                  setAudience={value => { void run(() => props.peer.setPresenceAudience(value)); }}
                  setReachability={value => { void run(() => props.peer.setReachability(value)); }} />
              </Match>
            </Switch>
          </PanelPopover>
        </>
      )}</Show>
    </Show>
  );
}
