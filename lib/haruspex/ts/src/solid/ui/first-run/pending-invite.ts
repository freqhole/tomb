import { decodeShareToken, type InviteSharePayload } from "../../../share/codec.js";
import { logger } from "../../../log.js";

const STORAGE_KEY = "haruspex.pending-invite";
const MAX_INPUT = 8192;
const log = logger("solid.first-run.pending-invite");

export type PendingInvite = { text: string; payload: InviteSharePayload };

function parse(text: string | null): PendingInvite | undefined {
  if (!text || text.length > MAX_INPUT || !text.startsWith("#share/")) return;
  const payload = decodeShareToken(text);
  if (payload?.kind === "invite") return { text, payload };
}

/** capture only invite fragments; unrelated links and hash routes belong to the host. */
export function readPendingInvite(includeStored = true): PendingInvite | undefined {
  if (typeof window === "undefined") return;
  const opened = parse(window.location.hash);
  if (opened) {
    try {
      window.localStorage.setItem(STORAGE_KEY, opened.text);
    } catch {
      log.warn("save", "pending invite storage failed");
      try {
        window.localStorage.removeItem(STORAGE_KEY);
      } catch {
        log.warn("remove", "pending invite removal failed");
      }
    }
    window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    return opened;
  }
  if (!includeStored) return;
  try {
    return parse(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    log.warn("read", "pending invite read failed");
    return;
  }
}

export function clearPendingInvite(text: string): void {
  let stored: string | null;
  try {
    stored = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    log.warn("clear-read", "pending invite read failed");
    return;
  }
  if (stored !== text) return;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    log.warn("clear-remove", "pending invite removal failed");
  }
}
