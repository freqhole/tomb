import { SocialPanel } from "../../../ts/src/solid/ui/index.js";
import type { RemotePeer } from "../../../ts/src/peer/peer.js";
import type { Peer } from "../../../ts/src/peer/api.js";
import { createSignal, onCleanup, onMount } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { shellErrors } from "./shell.js";

export function HelloTauriUi(props: { peer: Peer | RemotePeer }) {
  const [error, setError] = createSignal<string>();
  const [name, setName] = createSignal("hello tauri");
  onMount(() => {
    void invoke<string | null>("startup_error").then(value => value && setError(value)).catch(() => undefined);
    const updateName = () => {
      void props.peer.snapshot().then(snapshot => {
        setName(snapshot.self.name);
        return getCurrentWindow().setTitle(snapshot.self.name);
      }).catch(cause => setError(cause instanceof Error ? cause.message : String(cause)));
    };
    updateName();
    const stop = props.peer.subscribe(updateName);
    onCleanup(stop);
  });
  const onShellError = (event: Event) => setError((event as CustomEvent<string>).detail);
  shellErrors.addEventListener("error", onShellError);
  onCleanup(() => shellErrors.removeEventListener("error", onShellError));
  return (
    <main class="app-shell">
      <header class="app-header">
        <p class="eyebrow">hello tauri</p>
        <h1>{name()}</h1>
        <p>your social space, running locally and connecting directly.</p>
        {error() && <p role="alert">{error()}</p>}
      </header>
      <SocialPanel peer={props.peer} chat="off" />
    </main>
  );
}
