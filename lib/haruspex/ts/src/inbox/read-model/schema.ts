import { z } from "zod";
import { INBOX_STATES, type InboxKind } from "./contracts.js";

const kind = z.custom<InboxKind>((value) => typeof value === "string" &&
  (/^(friend-request|request-outcome|request-failed|group-invite|share|knock|knock-outcome|admin-event|security|device-link|system|chat-message)$/.test(value) ||
    /^app:[^/]+\/.+$/.test(value)));
const minute = z.int().min(0).max(1439);
export const notificationPolicy = z.object({
  // unknown categories survive a round trip; they are not acted on by this release.
  kinds: z.record(z.string(), z.boolean()),
  apps: z.record(z.string(), z.boolean()),
  quietHours: z.object({ start: minute, end: minute }).passthrough(),
  preview: z.enum(["full", "hidden"]),
}).partial().passthrough();

export const inboxEntryStatus = z.object({
  state: z.enum(INBOX_STATES),
  resolution: z.object({ how: z.string().min(1), at: z.int().nonnegative() }).passthrough().optional(),
}).passthrough();

export const inboxEntryId = z.string().min(1).max(256).refine((id) => {
  const colon = id.indexOf(":");
  // app ids are namespaced underneath the stable `item:` source prefix.
  return colon > 0 && colon < id.length - 1 &&
    (kind.safeParse(id.slice(0, colon)).success || id.startsWith("item:"));
});
