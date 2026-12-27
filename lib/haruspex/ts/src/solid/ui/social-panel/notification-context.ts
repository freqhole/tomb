import { createContext, createEffect, createSignal, onCleanup, onMount, type Accessor } from "solid-js";
import type { PeerNotifications } from "../../../inbox/read-model/contracts.js";

export const NotificationThread = createContext<{
  focused: Accessor<boolean>;
  view(thread: string): () => void;
}>();

export function useNotificationContext(
  notifications: PeerNotifications | undefined,
  thread: Accessor<string | undefined>,
  hostFocused?: Accessor<boolean | undefined>,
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
      void Promise.resolve(notifications?.setContext(context)).then(result => {
        if (result?.ok === false) console.error("notification viewing context refused", result);
      }).catch(error => console.error("notification viewing context failed", error));
    } catch (error) { console.error("notification viewing context failed", error); }
  };
  const currentFocus = () => hostFocused?.() ?? focused();
  createEffect(() => report({ focused: currentFocus(), thread: thread() }));
  onCleanup(() => report({ focused: false }));
  return currentFocus;
}
