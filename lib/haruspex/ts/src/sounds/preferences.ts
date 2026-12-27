import { DEFAULT_NOTIFICATION_PREFERENCES, type NotificationPreferences } from "./sounds.js";

/** local to this host and identity; other hosts can replace load/save on the controls. */
export function notificationPreferenceStorage(storage: Pick<Storage, "getItem" | "setItem">, identity: string) {
  const key = `haruspex.notifications.${identity}`;
  return {
    load(): NotificationPreferences {
      const text = storage.getItem(key);
      if (text === null) return DEFAULT_NOTIFICATION_PREFERENCES;
      const value: unknown = JSON.parse(text);
      if (typeof value !== "object" || value === null ||
        !("enabled" in value) || typeof value.enabled !== "boolean" ||
        !("friendOnline" in value) || typeof value.friendOnline !== "boolean" ||
        !("notification" in value) || typeof value.notification !== "boolean" ||
        !("chatMessage" in value) || typeof value.chatMessage !== "boolean") {
        throw new Error("invalid notification preferences");
      }
      const chats = "chats" in value ? value.chats : true;
      if (typeof chats !== "boolean") throw new Error("invalid notification preferences");
      return {
        enabled: value.enabled, chats,
        friendOnline: value.friendOnline, notification: value.notification, chatMessage: value.chatMessage,
      };
    },
    save: (preferences: NotificationPreferences) => storage.setItem(key, JSON.stringify(preferences)),
  };
}
