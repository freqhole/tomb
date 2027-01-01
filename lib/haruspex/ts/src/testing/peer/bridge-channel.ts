// an in-memory Channel for createRemotePeer tests. requests and replies cross as json text, as
// they would through a shell, so anything that would not survive serialization fails here too.

import type { BridgeEvent, BridgeReply, BridgeRequest, Channel } from "../../peer/remote.js";

export interface LoopbackChannel extends Channel {
  /** sends an event to every listener, as a shell forwards the bridge's change event. */
  emit(event: BridgeEvent): void;
}

export function createLoopbackChannel(
  handle: (request: BridgeRequest) => BridgeReply | Promise<BridgeReply>,
): LoopbackChannel {
  const listeners = new Set<(event: BridgeEvent) => void>();
  return {
    async call(request) {
      const reply = await handle(JSON.parse(JSON.stringify(request)) as BridgeRequest);
      return JSON.parse(JSON.stringify(reply)) as BridgeReply;
    },
    onEvent(listener) {
      const forward = (event: BridgeEvent) => listener(event);
      listeners.add(forward);
      return () => void listeners.delete(forward);
    },
    emit(event) {
      for (const listener of [...listeners]) listener(JSON.parse(JSON.stringify(event)) as BridgeEvent);
    },
  };
}

/** a Channel to a rust peer served by `haruspex::testing::serve_bridge`; development only. */
export function createHttpChannel(url: string, token: string): Channel {
  const at = (path: string) => `${url}/${path}?token=${encodeURIComponent(token)}`;
  return {
    // a text body keeps this a simple cross-origin request, so no preflight is needed.
    call: (request) => fetch(at("call"), { method: "POST", body: JSON.stringify(request) })
      .then(async (response) => response.ok ? await response.json() as BridgeReply : Promise.reject(new Error(response.statusText)))
      .catch((error: unknown) => ({ ok: false, error: { code: "failed", message: String(error) } })),
    onEvent(listener) {
      const socket = new WebSocket(at("events").replace(/^http/, "ws"));
      socket.onmessage = ({ data }) => listener(JSON.parse(String(data)) as BridgeEvent);
      return () => socket.close();
    },
  };
}
