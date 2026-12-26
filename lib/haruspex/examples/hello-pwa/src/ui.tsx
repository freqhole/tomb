import { createResource } from "solid-js";
import type { Peer } from "@freqhole/haruspex/peer";
import { SocialPanel, useT } from "@freqhole/haruspex/solid/ui";

export function HelloApp(props: { peer: Peer }) {
  const t = useT();
  const [snapshot] = createResource(() => props.peer.snapshot());
  return (
    <main class="hello-layout">
      <header class="hello-header">
        <p>{t("friends-list-title")}</p>
        <h1>{snapshot()?.self.name}</h1>
      </header>
      <SocialPanel peer={props.peer} chat="tab" />
    </main>
  );
}
