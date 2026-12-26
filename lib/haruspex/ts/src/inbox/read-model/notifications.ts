import { compareInboxIds } from "../state.js";
import type { InboxEntry, Notification, NotificationPolicy } from "./contracts.js";

const MINUTE = 60_000;
const COALESCE_MS = MINUTE;
const MAX_PER_MINUTE = 10;

export function notificationFor(entry: InboxEntry, policy: NotificationPolicy, now: number): Notification | undefined {
  const { id, kind, app, from, summary, createdAt, target } = entry;
  if (entry.state !== "unread" || (kind !== "security" &&
      (policy.kinds?.[kind] === false || (app !== undefined && policy.apps?.[app] === false)))) return;
  const quiet = policy.quietHours;
  const minute = Math.floor(now / MINUTE) % 1440;
  if (quiet && (quiet.start <= quiet.end ? minute >= quiet.start && minute < quiet.end :
    minute >= quiet.start || minute < quiet.end)) return;
  const urgency = kind === "security" ? "alert" : kind === "system" ? "info" : "normal";
  const title = { key: "inbox-notification-open" } as const;
  const chat = kind === "chat-message";
  const hidden = policy.preview === "hidden" || (chat && policy.preview !== "full");
  return {
    id, entryId: id, kind, urgency, ...(app === undefined ? {} : { app }),
    ...((!hidden || chat) && from ? { actor: from } : {}), title, body: hidden ? title : summary,
    groupKey: JSON.stringify(chat ? [kind, target.id] : [kind, app ?? null, hidden ? null : from?.id ?? null]), createdAt,
    target,
  };
}

export function notificationWindow() {
  const recent = new Map<string, number>();
  const deliveries: { at: number; alert: boolean }[] = [];
  function prune(now: number) {
    for (const [key, at] of recent) if (now - at >= COALESCE_MS) recent.delete(key);
    while (deliveries.length && now - deliveries[0]!.at >= MINUTE) deliveries.shift();
  }
  return (notification: Notification, now: number): boolean => {
    prune(now);
    const { groupKey, urgency } = notification;
    const alert = urgency === "alert";
    if (recent.has(groupKey) || deliveries.filter((delivery) => delivery.alert === alert).length >= MAX_PER_MINUTE) return false;
    recent.set(groupKey, now);
    deliveries.push({ at: now, alert });
    return true;
  };
}

export function coalescedNotifications(entries: readonly InboxEntry[], policy: NotificationPolicy, now: number) {
  const groups = new Map<string, number>();
  const items: Notification[] = [];
  for (const entry of entries) {
    const next = notificationFor(entry, policy, now);
    if (!next) continue;
    const latest = groups.get(next.groupKey);
    if (latest !== undefined && latest - next.createdAt < COALESCE_MS) continue;
    groups.set(next.groupKey, next.createdAt);
    items.push(next);
  }
  return items.sort((a, b) => b.createdAt - a.createdAt || compareInboxIds(a.id, b.id));
}
