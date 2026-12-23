import { SocialPanel } from "../../../ts/src/solid/ui/index.js";
import type { RemotePeer } from "../../../ts/src/peer/peer.js";
import { createSignal, onCleanup, onMount } from "solid-js";
import { invoke } from "@tauri-apps/api/core";
import { shellErrors } from "./shell.js";

export function HelloTauriUi(props: { peer: RemotePeer }) {
  const [error, setError] = createSignal<string>();
  onMount(() => {
    void invoke<string | null>("startup_error").then(value => value && setError(value)).catch(() => undefined);
  });
  const onShellError = (event: Event) => setError((event as CustomEvent<string>).detail);
  shellErrors.addEventListener("error", onShellError);
  onCleanup(() => shellErrors.removeEventListener("error", onShellError));
  return (
    <main class="app-shell">
      <header class="app-header">
        <p class="eyebrow">hello tauri</p>
        <h1>friends, wherever you are</h1>
        <p>your social space, running locally and connecting directly.</p>
        {error() && <p role="alert">{error()}</p>}
      </header>
      <SocialPanel peer={props.peer} />
    </main>
  );
}
