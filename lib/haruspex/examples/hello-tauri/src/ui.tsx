import { navigate, Workspace, type SocialPanelRoute, type SocialPanelTarget, type WorkspaceProps } from "../../../ts/src/solid/ui/index.js";
import type { RemotePeer } from "../../../ts/src/peer/peer.js";
import type { Peer } from "../../../ts/src/peer/api.js";
import { notificationSink } from "../../../ts/src/peer/notification-sink.js";
import { createSignal, onCleanup, onMount } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { isPermissionGranted, onAction, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { shellErrors } from "./shell.js";

export function HelloTauriUi(props: { peer: Peer | RemotePeer; hostShareConfig?: WorkspaceProps["hostShareConfig"] }) {
  const [error, setError] = createSignal<string>();
  const [route, setRoute] = createSignal<SocialPanelRoute>({ tab: "friends" });
  const [focused, setFocused] = createSignal<boolean>();
  const window = getCurrentWindow();
  const targets = new Map<number, SocialPanelTarget>();
  let id = 0;
  const show = notificationSink((title, body, target) => {
    void (async () => {
      if (await window.isFocused()) return;
      const allowed = await isPermissionGranted() || await requestPermission() === "granted";
      if (!allowed || await window.isFocused()) return;
      id = id % 2_147_483_647 + 1;
      targets.set(id, target);
      if (targets.size > 100) targets.delete(targets.keys().next().value!);
      sendNotification({ id, title, body });
    })().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
  });
  onMount(() => {
    let disposed = false;
    let stopFocus: (() => void) | undefined;
    void window.onFocusChanged(event => setFocused(event.payload)).then(stop => {
      if (disposed) stop();
      else {
        stopFocus = stop;
        void window.isFocused().then(initial => {
          if (!disposed) setFocused(current => current ?? initial);
        }).catch(cause => setError(String(cause)));
      }
    }).catch(cause => setError(String(cause)));
    void invoke<string | null>("startup_error")
      .then((value) => value && setError(value))
      .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    const updateName = () => {
      void props.peer
        .snapshot()
        .then((snapshot) => window.setTitle(snapshot.self.name))
        .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    };
    updateName();
    const stop = props.peer.subscribe(updateName);
    onCleanup(stop);
    let stopActions: (() => Promise<void>) | undefined;
    void onAction((event) => {
      if (event.actionId !== "tap" || !event.notification) return;
      const target = targets.get(event.notification.id);
      targets.delete(event.notification.id);
      if (target) setRoute(navigate(target));
      void (async () => {
        await window.unminimize();
        await window.show();
        await window.setFocus();
      })().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    }).then((listener) => {
      if (disposed) return void listener.unregister();
      stopActions = () => listener.unregister();
    }).catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
    onCleanup(() => { disposed = true; stopFocus?.(); void stopActions?.(); });
  });
  const onShellError = (event: Event) => setError((event as CustomEvent<string>).detail);
  shellErrors.addEventListener("error", onShellError);
  onCleanup(() => shellErrors.removeEventListener("error", onShellError));
  return (
    <main class="app-shell">
      {error() && <p role="alert">{error()}</p>}
      <Workspace peer={props.peer} chat="tab" route={route()} onRouteChange={setRoute} openFriendLinks
        hostShareConfig={props.hostShareConfig} notificationSink={show} notificationFocused={focused()} />
    </main>
  );
}
