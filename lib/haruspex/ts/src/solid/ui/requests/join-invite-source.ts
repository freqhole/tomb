import type { Peer } from "../../../peer/api.js";
import type { RemotePeer } from "../../../peer/remote.js";
import { decodeShareToken } from "../../../share/codec.js";
import type { JoinInviteSource } from "./join-invite.jsx";

const STORAGE_KEY = "haruspex.waiting-invites";
const MAX_INPUT = 8192;

export interface JoinInviteSourceOptions {
  /** the host app's resource id, never taken from the invitation itself. */
  resourceId?: string;
  resourceName?: string;
  storage?: Pick<Storage, "getItem" | "setItem">;
}

/** binds the existing join screen to the peer's authority-backed invite operations. */
export function createJoinInviteSource(peer: Peer | RemotePeer, options: JoinInviteSourceOptions = {}): JoinInviteSource {
  const storage = () => options.storage ?? globalThis.localStorage;
  const waiting = (text: string, add: boolean) => {
    const store = storage();
    const raw = store.getItem(STORAGE_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    if (!Array.isArray(parsed) || !parsed.every(value => typeof value === "string")) throw new Error("invalid waiting invites");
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
      const resource = payload.title ?? options.resourceName ?? "app";
      const inviter = payload.inviter && {
        id: payload.inviter.key, name: payload.inviter.name,
        initials: payload.inviter.name.split(/\s+/).slice(0, 2).map(word => [...word][0] ?? "").join("").toUpperCase(),
        tone: "pink" as const, description: "",
      };
      if (options.resourceId !== undefined && payload.resourceId !== options.resourceId) {
        return {
          resource: options.resourceName ?? "app",
          inviter,
          otherApp: true,
          otherAppName: payload.title || undefined,
          join: async () => false,
        };
      }
      const input = { authority: payload.nodeId, resource: payload.resourceId, code: payload.code };
      const result = await peer.invites.inspect(input);
      if (result.status === "unavailable") return null;
      const snapshot = inviter ? await peer.snapshot() : undefined;
      const friend = !!inviter && !!snapshot?.friends.groups.some(group => group.friends.some(row => row.person.id === inviter.id));
      const status = result.status === "used_up" ? "used"
        : result.status === "expired" || result.status === "revoked" ? result.status : undefined;
      return {
        resource, inviter, friend, status,
        role: result.status === "available" || result.status === "joined" ? result.role : undefined,
        join: async ({ befriend }) => {
          const outcome = await peer.invites.redeem(input);
          if (outcome.status === "unreachable") {
            waiting(text, true);
            return "waiting";
          }
          if (outcome.status === "joined") {
            let storageCleanupFailed = false;
            let friendRequestFailed = false;
            try { waiting(text, false); } catch { storageCleanupFailed = true; }
            if (befriend && inviter && !friend) {
              try { friendRequestFailed = !(await peer.addFriend(inviter.id)).ok; } catch { friendRequestFailed = true; }
            }
            return {
              status: "joined", role: outcome.role,
              ...(storageCleanupFailed && { storageCleanupFailed: true }),
              ...(friendRequestFailed && { friendRequestFailed: true }),
            };
          }
          if (outcome.status === "used_up") return { status: "used" };
          if (outcome.status === "expired" || outcome.status === "revoked") return { status: outcome.status };
          return false;
        },
      };
    },
  };
}
