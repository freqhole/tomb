import type { UnixMillis } from "../social/core/primitives.js";
import type { AppEntry, AppPatch, InboxItem, InboxState, InboxStoreError, Result } from "./model.js";

export function patchAppEntry(entry: AppEntry, {
  name = entry.name, description = entry.description, icon = entry.icon, visibility = entry.visibility,
}: AppPatch): AppEntry {
  return { ...entry, name, description, icon: icon ?? undefined, visibility, version: entry.version + 1 };
}

export function compareInboxIds(left: string, right: string): number {
  const encoder = new TextEncoder();
  const leftBytes = encoder.encode(left);
  const rightBytes = encoder.encode(right);
  for (let index = 0; index < Math.min(leftBytes.length, rightBytes.length); index++) {
    if (leftBytes[index] !== rightBytes[index]) return leftBytes[index]! - rightBytes[index]!;
  }
  return leftBytes.length - rightBytes.length;
}

export function transitionInboxState(
  item: InboxItem | null | undefined,
  expectedRev: number,
  state: InboxState,
  now: UnixMillis,
): Result<InboxItem, InboxStoreError> {
  if (!Number.isSafeInteger(now) || now < 0) {
    return { ok: false, error: { kind: "invalid-item" } };
  }
  if (!item || item.deleted_at !== null) {
    return { ok: false, error: { kind: "not-found" } };
  }
  if (item.rev !== expectedRev ||
      item.state === "accepted" || item.state === "declined" || item.state === "dismissed") {
    return { ok: false, error: { kind: "revision-conflict" } };
  }
  const allowed = (item.state === "new" && ["seen", "accepted", "declined", "dismissed"].includes(state)) ||
    (item.state === "seen" && ["accepted", "declined", "dismissed"].includes(state));
  if (!allowed) {
    return { ok: false, error: { kind: "revision-conflict" } };
  }
  if (item.rev >= Number.MAX_SAFE_INTEGER) {
    return { ok: false, error: { kind: "invalid-item" } };
  }
  return {
    ok: true,
    value: { ...item, state, rev: item.rev + 1, updated_at: now },
  };
}
