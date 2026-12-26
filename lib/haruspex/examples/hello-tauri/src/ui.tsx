import { navigate, Workspace, type SocialPanelRoute, type SocialPanelTarget } from "../../../ts/src/solid/ui/index.js";
import type { RemotePeer } from "../../../ts/src/peer/peer.js";
import type { Peer } from "../../../ts/src/peer/api.js";
import { notificationSink } from "../../../ts/src/peer/notification-sink.js";
import { createSignal, onCleanup, onMount } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isPermissionGranted, onAction, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { shellErrors } from "./shell.js";

export function HelloTauriUi(props: { peer: Peer | RemotePeer }) {
  const [error, setError] = createSignal<string>();
  const [route, setRoute] = createSignal<SocialPanelRoute>({ tab: "friends" });
  onMount(() => {
    void invoke<string | null>("startup_error")
      .then((value) => value && setError(value))
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    const updateName = () => {
      void props.peer
        .snapshot()
        .then((snapshot) => getCurrentWindow().setTitle(snapshot.self.name))
        .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    };
    updateName();
    const stop = props.peer.subscribe(updateName);
    onCleanup(stop);
    const notifications = props.peer.notifications;
    if (!notifications) throw new Error("peer notifications are unavailable");
    const targets = new Map<number, SocialPanelTarget>();
    let id = 0;
    let disposed = false;
    let stopNotifications: (() => void) | undefined;
    let stopActions: (() => Promise<void>) | undefined;
    void onAction((event) => {
      if (event.actionId !== "tap" || !event.notification) return;
      const target = targets.get(event.notification.id);
      targets.delete(event.notification.id);
      if (target) setRoute(navigate(target));
      void (async () => {
        const window = getCurrentWindow();
        await window.unminimize();
        await window.show();
        await window.setFocus();
      })().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    }).then((listener) => {
      if (disposed) return void listener.unregister();
      stopActions = () => listener.unregister();
      stopNotifications = notifications.subscribe(notificationSink((title, body, target) => {
        void (async () => {
          if (await getCurrentWindow().isFocused()) return;
          const allowed = await isPermissionGranted() || await requestPermission() === "granted";
          if (!allowed) return;
          id = id % 2_147_483_647 + 1;
          targets.set(id, target);
          if (targets.size > 100) targets.delete(targets.keys().next().value!);
          sendNotification({ id, title, body });
        })().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
      }), ({ kind }) => kind === "friend-request" || kind === "request-outcome");
    }).catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    onCleanup(() => { disposed = true; stopNotifications?.(); void stopActions?.(); });
  });
  const onShellError = (event: Event) => setError((event as CustomEvent<string>).detail);
  shellErrors.addEventListener("error", onShellError);
  onCleanup(() => shellErrors.removeEventListener("error", onShellError));
  return (
    <main class="app-shell">
      {error() && <p role="alert">{error()}</p>}
      <Workspace peer={props.peer} chat="tab" route={route()} onRouteChange={setRoute} />
    </main>
  );
}
