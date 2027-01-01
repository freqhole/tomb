// saved friends and joined apps that wait, after a restore, for their own counterpart to confirm
// them. the rows live in one versioned local-only record, apart from friend edges and
// joined-app rows, and grant nothing. a friend's verified friend-status yes or an app host's
// `granted` reply to the access check promotes only that row; no drops it, silence keeps it
// waiting, and a local removal or block drops it for good. the twin of the rust `people.rs`.

import { z } from "zod";
import type { PeerKey } from "../../../identity/index.js";
import { SocialStoreError, type SocialSnapshot, type SocialStore, type SocialTransaction } from "../../../social/core/contracts.js";
import { RecordIdSchema } from "../../../social/core/primitives.js";
import { joinedAppSchema, type JoinedApp } from "../../joined-apps/schema.js";
import { checkRestoredFriend } from "../app-access.js";
import { putRecord } from "../chat/records.js";
import type { CoreContext } from "../context.js";
import { isFriend } from "../devices/directory.js";
import { scopeFor } from "../ids.js";
import { readJoinedApps, writeJoinedApp } from "../joined-apps.js";
import { greetFriend } from "../profile/index.js";
import type { BackupPayload } from "./schema.js";
import { tupleCompare, utf8Compare } from "./schema.js";

const KIND = "restore_people";
const ID = RecordIdSchema.parse("local");
const LIMITS = { maxBytes: 2_000_000, maxDepth: 8 } as const;
const MAX_FRIENDS = 5000;
const MAX_APPS = 1000;

const state = z.enum(["waiting", "dropped"]);
type RowState = z.infer<typeof state>;
const peopleSchema = z.strictObject({
  friends: z.array(z.strictObject({ peer: joinedAppSchema.shape.authority, state })).max(MAX_FRIENDS),
  apps: z.array(joinedAppSchema.extend({ state }).strict()).max(MAX_APPS),
});
type People = z.output<typeof peopleSchema>;

/** the saved friends and joined apps still waiting for their own confirmation. */
export interface WaitingPeople {
  readonly friends: readonly PeerKey[];
  readonly apps: readonly JoinedApp[];
}

const appOrder = (row: { authority: string; app: string }) => [row.authority, row.app];

function sorted(people: People): boolean {
  return people.friends.every((row, at) => at === 0 || utf8Compare(people.friends[at - 1].peer, row.peer) < 0) &&
    people.apps.every((row, at) => at === 0 || tupleCompare(appOrder(people.apps[at - 1]), appOrder(row)) < 0);
}

async function load(tx: SocialTransaction) {
  const row = await tx.loadOpaque(KIND, ID, LIMITS);
  if (!row || row.deletedAt !== null) return { row, people: { friends: [], apps: [] } as People };
  const parsed = row.version === 1 ? peopleSchema.safeParse(row.value) : undefined;
  if (!parsed?.success || !sorted(parsed.data)) throw new Error("unreadable restore people record");
  return { row, people: parsed.data };
}

function waiting(people: People): WaitingPeople {
  return {
    friends: people.friends.filter(row => row.state === "waiting").map(({ peer }) => peer),
    apps: people.apps.filter(row => row.state === "waiting").map(({ state: _, ...app }) => app),
  };
}

async function readPeople(store: SocialStore): Promise<People> {
  const tx = await store.begin();
  try {
    return (await load(tx)).people;
  } finally {
    await tx.rollback();
  }
}

/** the waiting rows, for the backup facade. */
export async function waitingPeople(store: SocialStore): Promise<WaitingPeople> {
  return waiting(await readPeople(store));
}

/** applies `change` with compare/exchange, retrying a busy store; false when nothing changed. */
async function updatePeople(ctx: Pick<CoreContext, "store" | "clock">, change: (people: People) => boolean): Promise<boolean> {
  for (let attempt = 0; attempt < 16; attempt++) {
    const tx = await ctx.store.begin();
    let committing = false;
    try {
      const { row, people } = await load(tx);
      if (!change(people)) return false;
      people.friends.sort((a, b) => utf8Compare(a.peer, b.peer));
      people.apps.sort((a, b) => tupleCompare(appOrder(a), appOrder(b)));
      const next = peopleSchema.parse(people);
      await putRecord(tx, KIND, ID, next, row ?? undefined, ctx.clock.now(), false, LIMITS);
      committing = true;
      await tx.commit();
      return true;
    } catch (error) {
      if (committing) await tx.rollback().catch(() => undefined);
      if (!(error instanceof SocialStoreError) || error.code !== "conflict") throw error;
    } finally {
      if (!committing) await tx.rollback();
    }
  }
  throw new Error("restore people store remained busy");
}

/** moves one waiting row to `to`, or removes it with `undefined`; false if none waited. */
function settle<T extends { state: RowState }>(rows: T[], match: (row: T) => boolean, to: RowState | undefined): boolean {
  const at = rows.findIndex(row => row.state === "waiting" && match(row));
  if (at < 0) return false;
  if (to === undefined) rows.splice(at, 1);
  else rows[at] = { ...rows[at], state: to };
  return true;
}

/** true for a live friend edge, false for a removed or blocked one, undefined with none. */
function edgeState(snapshot: SocialSnapshot, peer: PeerKey): boolean | undefined {
  const edges = snapshot.edges.filter(edge => edge.peer_key === peer);
  if (edges.length === 0) return undefined;
  return edges.some(edge => edge.deleted_at == null && isFriend(edge.status));
}

/**
 * keeps a restored file's friends and apps as waiting rows, skipping live friends and joined apps;
 * a peer this identity blocked or removed is dropped, and a dropped row stays dropped.
 */
export async function importPeople(ctx: CoreContext, payload: Pick<BackupPayload, "friends" | "apps">): Promise<void> {
  const saved = payload.friends.map(({ peer }) => peer as PeerKey).filter(peer => peer !== ctx.key);
  const snapshot = await ctx.read(saved);
  const joined = await readJoinedApps(ctx.store);
  let dropped: PeerKey[] = [];
  const changed = await updatePeople(ctx, (people) => {
    let changed = false;
    dropped = [];
    for (const peer of saved) {
      const live = edgeState(snapshot, peer);
      if (live === true) continue;
      const to: RowState = live === false ? "dropped" : "waiting";
      const held = people.friends.find(row => row.peer === peer);
      if (held === undefined) people.friends.push({ peer, state: to });
      else if (held.state === "dropped" || held.state === to) continue;
      else {
        held.state = to;
        if (to === "dropped") dropped.push(peer);
      }
      changed = true;
    }
    for (const app of payload.apps) {
      const same = (row: { authority: string; app: string }) => row.authority === app.authority && row.app === app.app;
      if (joined.some(same) || people.apps.some(same)) continue;
      people.apps.push({ ...joinedAppSchema.parse(app), state: "waiting" });
      changed = true;
    }
    return changed;
  });
  for (const peer of dropped) await ctx.conversation.discard(peer);
  if (changed) ctx.options.onChange?.();
}

/** a local removal or block drops a waiting friend for good, discarding what was queued for them; false if none waited. */
export async function dropWaitingFriend(ctx: CoreContext, peer: PeerKey): Promise<boolean> {
  const dropped = await updatePeople(ctx, people => settle(people.friends, row => row.peer === peer, "dropped"));
  if (dropped) {
    await ctx.conversation.discard(peer);
    ctx.options.onChange?.();
  }
  return dropped;
}

/** a local removal of a waiting app drops it for good; false if none waited. */
export async function dropWaitingApp(ctx: CoreContext, authority: PeerKey, app: string): Promise<boolean> {
  const dropped = await updatePeople(ctx, people =>
    settle(people.apps, row => row.authority === authority && row.app === app, "dropped"));
  if (dropped) ctx.options.onChange?.();
  return dropped;
}

async function reconcileFriend(ctx: CoreContext, target: PeerKey): Promise<boolean> {
  const known = edgeState(await ctx.read([target]), target);
  let to: RowState | undefined;
  if (known !== undefined) to = known ? undefined : "dropped";
  else {
    const answer = await checkRestoredFriend(ctx, target);
    if (answer === undefined) return false;
    to = answer ? undefined : "dropped";
  }
  // settle first, so a removal or block that landed meanwhile keeps the row dropped.
  if (!await updatePeople(ctx, people => settle(people.friends, row => row.peer === target, to))) return false;
  if (to === "dropped") {
    await ctx.conversation.discard(target);
    return true;
  }
  if (known === undefined) {
    const restored = await ctx.friends.restoreConfirmed(target, ctx.ids.next("edge"), scopeFor(ctx.key, [target]), ctx.clock.now());
    if (!restored.ok) throw new Error(ctx.describe(restored.error));
    await ctx.remember(target);
    await ctx.devices?.adopt(target);
    ctx.sealed?.startSync(target);
    ctx.track(ctx.presence.beatTo(target));
    ctx.track(greetFriend(ctx, target));
    await ctx.timers.reconcile();
  }
  // what was written while they waited leaves now, through the normal chat path.
  ctx.track(ctx.outbox.reachable(target));
  return true;
}

/**
 * asks `target` about its own waiting rows: the friend-status query for a friend row, the app host's access
 * check for each app row. only `target`'s verified answer settles its rows.
 */
export async function reconcilePeople(ctx: CoreContext, target: PeerKey): Promise<void> {
  const rows = waiting(await readPeople(ctx.store));
  let changed = false;
  if (rows.friends.includes(target)) changed = await reconcileFriend(ctx, target) || changed;
  for (const app of rows.apps.filter(({ authority }) => authority === target)) {
    const access = await ctx.appAccess.check(target, app.app);
    if (access === "unconfirmed") continue;
    const to = access === "granted" ? undefined : "dropped";
    if (!await updatePeople(ctx, people =>
      settle(people.apps, row => row.authority === target && row.app === app.app, to))) continue;
    if (to === undefined) await writeJoinedApp(ctx, target, app.app, true);
    changed = true;
  }
  if (changed) ctx.options.onChange?.();
}

/** asks again whoever is waiting, `target` alone when given, after they come back in reach. */
export async function reconcileWaitingPeople(ctx: CoreContext, target?: PeerKey): Promise<void> {
  const rows = waiting(await readPeople(ctx.store));
  const targets = [...new Set([...rows.friends, ...rows.apps.map(({ authority }) => authority as PeerKey)])]
    .filter(peer => target === undefined || peer === target)
    .sort(utf8Compare);
  for (const peer of targets) await reconcilePeople(ctx, peer);
}
