import { SocialPanel } from "../../../ts/src/solid/ui/index.js";
import type { RemotePeer } from "../../../ts/src/peer/peer.js";

export function HelloTauriUi(props: { peer: RemotePeer }) {
  return (
    <main class="app-shell">
      <header class="app-header">
        <p class="eyebrow">hello tauri</p>
        <h1>friends, wherever you are</h1>
        <p>your social space, running locally and connecting directly.</p>
      </header>
      <SocialPanel peer={props.peer} />
    </main>
  );
}
