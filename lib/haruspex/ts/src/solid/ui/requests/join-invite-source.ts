import type { Peer } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import { logger } from "../../../log.js";
import { decodeShareToken } from "../../../share/codec.js";
import type { JoinInviteSource } from "./join-invite.jsx";

const STORAGE_KEY = "haruspex.waiting-invites";
const MAX_INPUT = 8192;
const log = logger("solid.request.waiting-invites");

export interface JoinInviteSourceOptions {
  /** the host app's resource id, never taken from the invitation itself. */
  resourceId?: string;
  resourceName?: string;
  storage?: Pick<Storage, "getItem" | "setItem">;
}

function readWaiting(store: Pick<Storage, "getItem">): string[] {
  const raw = store.getItem(STORAGE_KEY);
  const parsed: unknown = raw === null ? [] : JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every(value => typeof value === "string")) throw new Error("invalid waiting invites");
  return parsed;
}

export async function retryWaitingInvites(source: JoinInviteSource, active: () => boolean, storage?: JoinInviteSourceOptions["storage"]) {
  try {
    for (const text of readWaiting(storage ?? globalThis.localStorage)) {
      if (!active()) break;
      const invite = await source.inspect(text);
      if (active() && invite && !invite.otherApp) await invite.join({ befriend: false });
    }
  } catch { log.warn("retry", "waiting invite retry failed"); }
}

/** previews local link hints; only Join contacts the authority. */
export function createJoinInviteSource(peer: Peer | RemotePeer, options: JoinInviteSourceOptions = {}): JoinInviteSource {
  const storage = () => options.storage ?? globalThis.localStorage;
  const waiting = (text: string, add: boolean) => {
    const store = storage();
    const parsed = readWaiting(store);
    if (!add && !parsed.includes(text)) return;
    const next = parsed.filter(value => value !== text);
    if (add) next.push(text);
    const encoded = JSON.stringify(next);
    store.setItem(STORAGE_KEY, encoded);
    if (store.getItem(STORAGE_KEY) !== encoded) throw new Error("waiting invite storage failed");
  };
  return {
    async inspect(text) {
      if (!text || text.length > MAX_INPUT || !("invites" in peer)) return null;
      const payload = decodeShareToken(text);
      if (payload?.kind !== "invite") return null;
      const inviter = payload.inviter && {
        id: payload.inviter.key, name: payload.inviter.name,
        initials: payload.inviter.name.split(/\s+/).slice(0, 2).map(word => [...word][0] ?? "").join("").toUpperCase(),
        tone: "pink" as const, description: "",
      };
      if (options.resourceId !== undefined && payload.resourceId !== options.resourceId) {
        return {
          inviter,
          otherApp: true,
          otherAppName: payload.title || undefined,
          join: async () => false,
        };
      }
      const input = { authority: payload.nodeId, resource: payload.resourceId, code: payload.code };
      return {
        resource: payload.title, resourceName: options.resourceName, inviter,
        join: async () => {
          const outcome = await peer.invites.redeem(input);
          if (outcome.status === "unreachable") {
            waiting(text, true);
            return "waiting";
          }
          if (outcome.status === "joined") {
            let storageCleanupFailed = false;
            try { waiting(text, false); } catch { storageCleanupFailed = true; }
            return {
              status: "joined", role: outcome.role,
              ...(storageCleanupFailed && { storageCleanupFailed: true }),
            };
          }
          if (outcome.status === "used_up" || outcome.status === "expired" || outcome.status === "revoked") {
            try { waiting(text, false); } catch { log.warn("clear", "waiting invite cleanup failed"); }
            return { status: outcome.status === "used_up" ? "used" : outcome.status };
          }
          return false;
        },
      };
    },
  };
}
