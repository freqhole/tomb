import type { Notification } from "../inbox/read-model/contracts.js";
import type { FriendView } from "../panel/view-models/friend-list.js";

export type NotificationSound = "friendOnline" | "notification" | "chatMessage";
export interface SoundPort {
  play(sound: NotificationSound): void;
}
export interface NotificationPreferences extends Readonly<Record<NotificationSound, boolean>> {
  readonly enabled: boolean;
}
export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  enabled: true, friendOnline: true, notification: true, chatMessage: true,
};
export const silentSoundPort: SoundPort = { play: () => {} };

// needs: CHAT-CORE-1 adds chat-message to Notification["kind"].
export type SoundNotification = Omit<Notification, "kind"> & { readonly kind: Notification["kind"] | "chat-message" };

/** host-owned notification preferences and sink; independent of Solid and browser audio. */
export function createNotificationControls(options: {
  initial?: NotificationPreferences;
  sound?: SoundPort;
  save?: (preferences: NotificationPreferences) => void;
  show?: (notification: SoundNotification) => void;
  focused?: () => boolean;
} = {}) {
  let preferences = options.initial ?? DEFAULT_NOTIFICATION_PREFERENCES;
  let online: Map<string, boolean> | undefined;
  const listeners = new Set<() => void>();
  const play = (sound: NotificationSound) => {
    if (preferences.enabled && preferences[sound]) (options.sound ?? silentSoundPort).play(sound);
  };
  return {
    read: () => preferences,
    update(change: Partial<NotificationPreferences>) {
      const previous = preferences;
      const next = { ...preferences, ...change };
      options.save?.(next);
      preferences = next;
      for (const listener of listeners) listener();
      // turning a sound on previews it; the toggle is the user gesture that lets audio play.
      for (const sound of ["friendOnline", "notification", "chatMessage"] as const) {
        if (!previous[sound] && next[sound]) play(sound);
      }
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notify(notification: SoundNotification) {
      if (!preferences.enabled) return;
      const chat = notification.kind === "chat-message";
      play(chat ? "chatMessage" : "notification");
      // the core decides mute, seen-thread suppression and coalescing; focused chat only sounds.
      if (!chat || !options.focused?.()) options.show?.(notification);
    },
    presence(friends: readonly FriendView[]) {
      const next = new Map(friends.map(friend => [friend.person.id, friend.presence === "online"]));
      if (online && friends.some(friend => next.get(friend.person.id) && online?.get(friend.person.id) === false)) play("friendOnline");
      online = next;
    },
  };
}
export type NotificationControls = ReturnType<typeof createNotificationControls>;
