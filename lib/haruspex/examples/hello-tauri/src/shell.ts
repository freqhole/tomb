import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { BridgeEvent, BridgeReply, BridgeRequest, Channel } from "../../../ts/src/peer/peer.js";

export const channel: Channel = {
  call: (request: BridgeRequest) => invoke<BridgeReply>("haruspex_call", { request }),
  onEvent(listener) {
    let cancelled = false;
    let stop: (() => void) | undefined;
    void listen<BridgeEvent>("haruspex_event", event => listener(event.payload))
      .then(unlisten => cancelled ? unlisten() : (stop = unlisten));
    return () => { cancelled = true; stop?.(); };
  },
};
