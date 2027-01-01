import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { BridgeEvent, BridgeReply, BridgeRequest, Channel } from "../../../ts/src/peer/peer.js";

const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error);

const channel: Channel = {
  call: request => invoke<BridgeReply>("haruspex_call", { request })
    .catch(error => ({ ok: false, error: { code: "failed", message: messageOf(error) } })),
  onEvent(listener) {
    let cancelled = false;
    let stop: (() => void) | undefined;
    void listen<BridgeEvent>("haruspex_event", event => listener(event.payload))
      .then(unlisten => cancelled ? unlisten() : (stop = unlisten));
    return () => {
      cancelled = true;
      stop?.();
    };
  },
};

export const shellChannel = "__TAURI_INTERNALS__" in window ? channel : undefined;
