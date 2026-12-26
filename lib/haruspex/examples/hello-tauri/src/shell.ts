import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { BridgeEvent, BridgeReply, BridgeRequest, Channel } from "../../../ts/src/peer/peer.js";

export const shellErrors = new EventTarget();

const report = (level: "error" | "warn" | "info", message: string) => {
  void invoke("log_from_webview", { level, message }).catch(() => undefined);
};

window.addEventListener("error", event => report("error", event.error?.stack ?? event.message));
window.addEventListener("unhandledrejection", event => {
  report("error", event.reason instanceof Error ? event.reason.stack ?? event.reason.message : String(event.reason));
});
const consoleError = console.error;
console.error = (...values: unknown[]) => {
  report("error", values.map(value => value instanceof Error ? value.stack ?? value.message : String(value)).join(" "));
  consoleError(...values);
};

export const channel: Channel = {
  call: (request: BridgeRequest) => invoke<BridgeReply>("haruspex_call", { request }).catch(error => {
    const message = error instanceof Error ? error.message : String(error);
    report("error", `invoke ${request.method} failed: ${message}`);
    return { ok: false, error: { code: "failed", message } };
  }),
  onEvent(listener) {
    let cancelled = false;
    let stop: (() => void) | undefined;
    void listen<BridgeEvent>("haruspex_event", event => listener(event.payload))
      .then(unlisten => cancelled ? unlisten() : (stop = unlisten))
      .catch(error => {
        const message = `failed to listen for haruspex events: ${error instanceof Error ? error.message : String(error)}`;
        report("error", message);
        shellErrors.dispatchEvent(new CustomEvent("error", { detail: message }));
      });
    return () => { cancelled = true; stop?.(); };
  },
};
