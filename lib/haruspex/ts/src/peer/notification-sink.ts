import { defaultUiTranslator } from "../i18n/index.js";
import type { InboxMessage, Notification, NotificationSink } from "../inbox/read-model/contracts.js";

function translate(message: InboxMessage): string {
  switch (message.key) {
    case "inbox-summary-share":
      return defaultUiTranslator(message.key, message.values);
    case "inbox-notification-chat-preview":
      return defaultUiTranslator(message.key, message.values);
    case "policy-update-required-detail":
      return defaultUiTranslator(message.key, message.values);
    default:
      return defaultUiTranslator(message.key);
  }
}

export function notificationSink(
  show: (title: string, body: string, target: Notification["target"]) => void,
): NotificationSink {
  return ({ title, body, target }) =>
    show(translate(title), translate(body), target);
}
