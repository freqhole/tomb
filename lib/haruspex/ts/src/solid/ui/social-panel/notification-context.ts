import { createEffect, createSignal, onCleanup, onMount, type Accessor } from "solid-js";
import type { PeerNotifications } from "../../../inbox/read-model/contracts.js";

/** needs: CHAT-CORE-1 supplies peer.notifications.setContext on local and remote peers. */
export function useNotificationContext(
  notifications: (PeerNotifications & { setContext?: (context: { focused: boolean; thread?: string }) => unknown }) | undefined,
  thread: Accessor<string | undefined>,
) {
  const [focused, setFocused] = createSignal(false);
  onMount(() => {
    const focus = () => setFocused(document.visibilityState !== "hidden" && document.hasFocus());
    const blur = () => setFocused(false);
    focus();
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", focus);
    onCleanup(() => {
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", focus);
    });
  });
  const report = (context: { focused: boolean; thread?: string }) => {
    try {
      void Promise.resolve(notifications?.setContext?.(context)).then(result => {
        if (typeof result === "object" && result !== null && "ok" in result && result.ok === false) {
          console.error("notification viewing context refused", result);
        }
      }).catch(error => console.error("notification viewing context failed", error));
    } catch (error) { console.error("notification viewing context failed", error); }
  };
  createEffect(() => report({ focused: focused(), thread: thread() }));
  onCleanup(() => report({ focused: focused() }));
  return focused;
}
