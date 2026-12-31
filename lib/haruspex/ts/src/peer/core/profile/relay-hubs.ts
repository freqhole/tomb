// `haruspex.relay-hubs`: which relay hub holds each app a person shares with friends, so a friend on
// another hub for the same app also collects there. friend-only and peer-owned, as in Rust.

import { parsePeerKey, type PeerKey } from "../../../identity/index.js";
import { DEFAULT_RECORD_LIMITS } from "../../../record/extra.js";
import type { CoreContext } from "../context.js";
import { isFriend } from "../devices/directory.js";
import { FRIEND_EXT_KIND, RELAY_HUBS_NAMESPACE, type AppRelay } from "./rules.js";
import { readRelayHubs } from "./schema.js";

/** at most this many friends' relay hubs are collected from on each refresh, after this peer's own. */
export const MAX_FRIEND_HUBS = 3;

/** the app relay hubs this peer has not turned off. */
export async function appRelaysInUse(ctx: CoreContext): Promise<{ readonly app: string; readonly key: PeerKey }[]> {
  const registered = await ctx.inbox.listApps();
  if (!registered.ok) throw new Error("app registry unavailable");
  return registered.value
    .filter(app => app.relay?.provides === true && (ctx.relayUse[app.app] ?? "use") === "use")
    .map(app => ({ app: app.app, key: app.relay!.key }));
}

/** only apps this peer uses with its relay hub on, never its own hubs, at most `MAX_FRIEND_HUBS`. */
export function chooseFriendHubs(me: PeerKey, mine: readonly AppRelay[], disclosed: readonly unknown[]): PeerKey[] {
  const apps = new Set(mine.map(({ app }) => app));
  const seen = new Set<string>([me, ...mine.map(({ key }) => key)]);
  const chosen: PeerKey[] = [];
  for (const value of disclosed) {
    const entries = Object.entries(readRelayHubs(value)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    for (const [app, hub] of entries) {
      if (chosen.length === MAX_FRIEND_HUBS) return chosen;
      const key = parsePeerKey(hub);
      if (apps.has(app) && key.ok && !seen.has(key.peer_key)) {
        seen.add(key.peer_key);
        chosen.push(key.peer_key);
      }
    }
  }
  return chosen;
}

/** read from live friend rows, so unfriending, blocking, or a profile without the entry drops them. */
export async function friendRelayHubs(ctx: CoreContext, mine: readonly AppRelay[]): Promise<PeerKey[]> {
  const { edges } = await ctx.read();
  const friends = new Set(edges.filter(edge => edge.deleted_at == null && isFriend(edge.status)).map(edge => edge.peer_key));
  const tx = await ctx.store.begin();
  try {
    const rows = await tx.listOpaque(FRIEND_EXT_KIND, DEFAULT_RECORD_LIMITS);
    return chooseFriendHubs(ctx.key, mine, rows.flatMap(({ id, deletedAt, value }) => {
      const key = parsePeerKey(id);
      return key.ok && deletedAt === null && friends.has(key.peer_key) && value !== null && typeof value === "object"
        && !Array.isArray(value) ? [value[RELAY_HUBS_NAMESPACE]] : [];
    }));
  } finally {
    await tx.rollback();
  }
}
