import { batch, createContext, createEffect, createSignal, onCleanup, onMount, type Accessor } from "solid-js";
import { logger } from "../../../log.js";
import type { PeerNotifications } from "../../../inbox/read-model/contracts.js";

const log = logger("solid.social.notification");

export const NotificationThread = createContext<{
  focused: Accessor<boolean>;
  view(thread: string): () => void;
}>();

export function useNotificationContext(
  notifications: PeerNotifications | undefined,
  thread: Accessor<string | undefined>,
  hostFocused?: Accessor<boolean | undefined>,
) {
  const [visible, setVisible] = createSignal(false);
  const [focused, setFocused] = createSignal(false);
  onMount(() => {
    const focus = () => setFocused(document.hasFocus());
    const blur = () => setFocused(false);
    const sync = () => batch(() => {
      setVisible(document.visibilityState !== "hidden");
      focus();
    });
    sync();
    window.addEventListener("focus", focus);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", sync);
    onCleanup(() => {
      window.removeEventListener("focus", focus);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", sync);
    });
  });
  const report = (context: { focused: boolean; thread?: string }) => {
    try {
      void Promise.resolve(notifications?.setContext(context)).then(result => {
        if (result?.ok === false) log.error("context-refused", "notification context refused");
      }).catch(() => log.error("context-failed", "notification context failed"));
    } catch { log.error("context-threw", "notification context failed"); }
  };
  const currentFocus = () => visible() && (hostFocused?.() ?? focused());
  createEffect(() => report({ focused: currentFocus(), thread: thread() }));
  onCleanup(() => report({ focused: false }));
  return currentFocus;
}
