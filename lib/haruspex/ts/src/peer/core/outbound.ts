// the commands a user gives this peer, and the answer to a request that was already resolved.

import { deviceAppearanceFields, type DeviceAppearance } from "../../devices/schema.js";
import type { PeerKey } from "../../identity/index.js";
import type { FriendRequestAction } from "../../panel/view-models/friend-requests.js";
import { liveEdge } from "../../social/friend/edge.js";
import { normalizeTag } from "../../social/friend/labels.js";
import { recordIdLookupKey } from "../../social/core/decision.js";
import type { Decision, Result, SocialError, SocialScope } from "../../social/core/contracts.js";
import { checkLimit, type LimitReached } from "../../social/core/limits.js";
import { parsePresenceAudience, type PresenceAudience } from "../../social/profile/presence.js";
import { parseReachability, type Reachability } from "../../social/profile/reachability.js";
import { RecordIdSchema, RequestIdSchema, type UnixMillis } from "../../social/core/primitives.js";
import { friendOutcomeBody, friendRequestBody, outboundIntroduction } from "../../social/request/wire.js";
import type { SyncRecord } from "../../sync/merge.js";
import type { OutboxItem, OutboxResult } from "../outbox.js";
import { queueRemoval } from "./devices/removal.js";
import { dropWaitingFriend } from "./backup/people.js";
import type { CoreContext } from "./context.js";
import { isFriend, type DeviceChangeResult } from "./devices/directory.js";
import { decisionIds, scopeFor } from "./ids.js";
import { countLimits } from "./limits/count.js";
import { OUTBOX_UNREACHABLE } from "./outbox.js";
import { greetFriend, updateProfile } from "./profile/index.js";
import { mutualsTicketExt } from "./profile/mutuals.js";
import type { ProfilePatch } from "./profile/rules.js";
import { updateSettings, writeSettings, type SettingsResult } from "./settings/index.js";
import type { SettingsPatch } from "./settings/rules.js";

export type CommandResult = DeviceChangeResult | {
  readonly ok: false;
  readonly reason: "refused" | "failed";
  readonly detail: string;
} | LimitReached | Extract<Awaited<ReturnType<typeof updateProfile>>, { ok: false }> | SettingsResult;

export type CoreCommand =
  | { kind: "addFriend"; peer: PeerKey; introduction?: string }
  | { kind: "respondToRequest"; requestId: string; action: FriendRequestAction }
  | { kind: "block" | "unblock"; peer: PeerKey }
  /** `keepChat` keeps the conversation with a line saying where the friendship ended; otherwise it is deleted on every device. */
  | { kind: "remove"; peer: PeerKey; keepChat?: boolean }
  | { kind: "setAlias"; peer: PeerKey; alias: string | null }
  | { kind: "addTag" | "removeTag"; peer: PeerKey; tag: string }
  | { kind: "setPresenceAudience"; audience: PresenceAudience }
  | { kind: "setReachability"; reachability: Reachability }
  | { kind: "updateSettings"; patch: SettingsPatch }
  | { kind: "updateProfile"; patch: ProfilePatch }
  | { kind: "removeDevice" | "restoreDevice"; key: PeerKey }
  | { kind: "editDeviceAppearance"; key: PeerKey; appearance: DeviceAppearance };

const refused = (detail: string): CommandResult => ({ ok: false, reason: "refused", detail });
/** the retry reason of a friend request a relay hub holds while direct delivery goes on. */
const RELAYED = "relayed";

function commandError(ctx: CoreContext, error: SocialError): CommandResult {
  return { ok: false, reason: error.code === "store" ? "failed" : "refused", detail: ctx.describe(error) };
}

/** a new friend past the friends limit is refused; a peer that already has a live edge is left to the engine. */
async function friendLimit(ctx: CoreContext, peer: PeerKey): Promise<LimitReached | undefined> {
  const snapshot = await ctx.read([peer]);
  if (isFriend(liveEdge(snapshot, peer)?.status)) return undefined;
  return checkLimit(ctx.limits, "friends", countLimits(snapshot).friends);
}

async function addFriend(ctx: CoreContext, to: PeerKey, introduction?: string): Promise<CommandResult> {
  const limited = await friendLimit(ctx, to);
  if (limited) return limited;
  const requestId = ctx.ids.next("request");
  const eventKey = ctx.ids.next("event");
  let staged: OutboxResult | undefined;
  const sent = await ctx.service.sendFriendRequest(
    { to, introduction: { ...ctx.intro, message: introduction ?? null } },
    scopeFor(ctx.key, [to]),
    ctx.clock.now(),
    decisionIds({ eventKey, kind: "send_friend_request", peer: to, requestId }),
    async (tx, decision) => {
      for (const op of decision.delta.operations) {
        if (op.op !== "upsert" || op.record.kind !== "outbound_request") continue;
        const { id, expires_at } = op.record.record;
        staged = await ctx.outbox.insert(tx, {
          id, kind: "friend-request", target: to, payloadRef: id,
          expiresAt: expires_at ?? undefined,
        });
        if (!staged.ok) throw new Error(staged.detail);
      }
    },
  );
  if (staged && !staged.ok) return staged.reason === "limit_reached" ? staged
    : { ok: false, reason: "failed", detail: staged.detail };
  if (!sent.ok) return commandError(ctx, sent.error);
  if (sent.value.outcome.kind === "refused") {
    return refused(`cannot add this peer: ${sent.value.outcome.reason}`);
  }
  await ctx.remember(to);
  await ctx.timers.reconcile();
  if (staged?.ok) {
    const result = await ctx.outbox.committed(staged.value);
    if (!result.ok) return { ok: false, reason: "failed", detail: result.detail };
    const reason = result.value.lastError;
    if (reason && reason !== "unreachable" && reason !== "awaiting_outcome" && reason !== RELAYED) {
      return { ok: false, reason: "failed", detail: reason };
    }
  }
  return { ok: true };
}

export function registerFriendOutbox(ctx: CoreContext): void {
  const requestFor = (snapshot: Awaited<ReturnType<CoreContext["readSender"]>>, item: OutboxItem) =>
    snapshot.outboundRequests.find((request) =>
      request.id === item.payloadRef && request.to.key === item.target && request.deleted_at == null);
  ctx.outbox.register("friend-request", {
    retryEarlyAfterUnreachable: false,
    async send(item) {
      const snapshot = await ctx.readSender(item.target, true);
      const request = requestFor(snapshot, item);
      if (!request || request.expires_at == null || liveEdge(snapshot, item.target)?.status === "blocked") {
        return { status: "cancelled" };
      }
      if (request.status !== "pending") return { status: "accepted" };
      const delivery = await ctx.send(item.target, {
        ...friendRequestBody({
          from: ctx.key,
          introduction: { ...ctx.intro, message: outboundIntroduction(request) ?? null },
          requestId: request.id, sentAt: request.sent_at, expiresAt: request.expires_at,
        }),
        ext: await mutualsTicketExt(ctx, item.target, request.expires_at),
      }, item.attempts === 1);
      // a direct v1 stream acknowledges bytes, not admission; the signed outcome ends retries.
      // a hub holding it does not end delivery: keep dialing until the device answers or it expires.
      // a hub that took an earlier copy still holds it when a re-put fails.
      const held = item.lastError === RELAYED ? RELAYED : OUTBOX_UNREACHABLE;
      return {
        status: "retry",
        reason: delivery === "relayed" ? RELAYED : delivery === "direct" ? "awaiting_outcome" : held,
      };
    },
    async cancel(tx, item) {
      const request = requestFor(await tx.load(scopeFor(ctx.key, [item.target], ["outbound_request"])), item);
      if (request?.status !== "pending") return;
      await tx.apply({ claim: null, policyTrace: [], rateWindows: [], operations: [{
        op: "tombstone", record_kind: "outbound_request", id: RecordIdSchema.parse(request.id),
        expected_rev: request.rev, deleted_at: ctx.clock.now(),
      }] });
    },
  });
}

const REMOVE_OUTBOX = "friend-remove";

/** now, when `peer` is still a friend that a removal or block should tell. */
async function removalTime(ctx: CoreContext, peer: PeerKey): Promise<UnixMillis | undefined> {
  return isFriend(liveEdge(await ctx.read([peer]), peer)?.status) ? ctx.clock.now() : undefined;
}

/** a friend should only ever hear of a removal it can still act on. */
export function registerFriendRemoveOutbox(ctx: CoreContext): void {
  ctx.outbox.register(REMOVE_OUTBOX, {
    async send(item) {
      const removedAt = /^\d+$/.test(item.payloadRef) ? Number(item.payloadRef) : NaN;
      if (!Number.isSafeInteger(removedAt) || await removalTime(ctx, item.target) !== undefined) return { status: "cancelled" };
      const delivery = await ctx.send(item.target, { type: REMOVE_OUTBOX, v: 1, fromNodeId: ctx.key, removedAt });
      return delivery === "direct" ? { status: "accepted" } : { status: "retry", reason: OUTBOX_UNREACHABLE };
    },
  });
}

/** ends the conversation with a friend that was just removed or blocked, and queues the signed notice telling them. */
async function endFriendship(ctx: CoreContext, peer: PeerKey, removedAt: UnixMillis | undefined, keepChat: boolean): Promise<void> {
  if (removedAt === undefined) return;
  await ctx.conversation.end(peer, !keepChat, removedAt);
  const queued = await ctx.outbox.enqueue({
    id: ctx.ids.next(REMOVE_OUTBOX), kind: REMOVE_OUTBOX, target: peer, payloadRef: String(removedAt),
  });
  if (!queued.ok) ctx.emergent("friend_remove_queue_failed", queued.detail, peer);
}

async function resolveRequest(
  ctx: CoreContext,
  requestId: string,
  action: FriendRequestAction,
): Promise<CommandResult> {
  const snapshot = await ctx.read();
  const now = ctx.clock.now();
  const pending = snapshot.pendingRequests.find((request) =>
    request.id === requestId && request.status === "pending" && request.deleted_at == null &&
    (request.expires_at == null || request.expires_at > now)
  );
  if (pending === undefined) return refused("no such pending request");
  const peer = pending.from.key;
  if (action === "block") return blockPeer(ctx, peer);
  const limited = action === "accept" ? await friendLimit(ctx, peer) : undefined;
  if (limited) return limited;
  const event = {
    requestId: RequestIdSchema.parse(pending.id),
    peer,
    resolverProfile: { name: ctx.profile.name, bio: ctx.profile.bio ?? undefined },
  };
  const scope = scopeFor(ctx.key, [peer]);
  const ids = decisionIds({ eventKey: ctx.ids.next("event"), kind: "resolve_request", peer, requestId: pending.id });
  if (action === "ignore") {
    let marker: SyncRecord | undefined;
    const ignored = await ctx.service.ignoreFriendRequest(event, scope, now, ids, async (tx, author, at) => {
      marker = await ctx.syncStore.writeIgnoredIdentity(tx, author, at);
    });
    if (!ignored.ok) return commandError(ctx, ignored.error);
    if (ctx.sync && marker) ctx.track(ctx.sync.push([marker]));
    await ctx.timers.reconcile();
    return { ok: true };
  }
  const outcome = action === "accept" ? "accepted" : "rejected";
  const resolved = await ctx.service.resolveFriendRequest({ ...event, outcome }, scope, now, ids);
  if (!resolved.ok) return commandError(ctx, resolved.error);
  if (outcome === "accepted") await ctx.devices?.adopt(peer);
  const { resolvedAt, requestDeadline } = resolved.value.outcome;
  const delivered = await ctx.send(peer, friendOutcomeBody({
    from: ctx.key,
    outcome,
    profile: ctx.profile,
    requestId: pending.id,
    resolvedAt,
    requestDeadline,
  }), true);
  if (delivered === "failed") {
    // the outbox keeps it for when the requester shows up, and a resent request is answered again.
    ctx.emergent("outcome_unsent", `the ${outcome} outcome for ${pending.id} was not delivered`);
  }
  if (outcome === "accepted") {
    ctx.sealed?.startSync(peer);
    await ctx.conversation.line(peer, "again");
    ctx.track(ctx.presence.beatTo(peer));
    ctx.track(greetFriend(ctx, peer));
  }
  await ctx.timers.reconcile();
  return { ok: true };
}

/** alias and tag changes only touch a friend we already have: there is no edge to edit for a stranger. */
async function editFriend(
  ctx: CoreContext,
  peer: PeerKey,
  change: (scope: SocialScope, now: UnixMillis) => Promise<Result<Decision, SocialError>>,
  tag?: string,
): Promise<CommandResult> {
  const scope = scopeFor(ctx.key, [peer]);
  const snapshot = await ctx.read([peer]);
  const edge = liveEdge(snapshot, peer);
  if (edge === undefined) return refused("no such friend");
  const normalized = tag === undefined ? undefined : normalizeTag(tag);
  if (normalized?.ok && !edge.tags.includes(normalized.value)) {
    const limited = checkLimit(ctx.limits, "tagsPerFriend", edge.tags.length) ?? (
      snapshot.edges.some((other) => other.deleted_at == null && other.tags.includes(normalized.value))
        ? undefined : checkLimit(ctx.limits, "tags", countLimits(snapshot).tags));
    if (limited) return limited;
  }
  const changed = await change(scope, ctx.clock.now());
  return changed.ok ? { ok: true } : commandError(ctx, changed.error);
}

async function blockPeer(ctx: CoreContext, peer: PeerKey): Promise<CommandResult> {
  await dropWaitingFriend(ctx, peer);
  const removedAt = await removalTime(ctx, peer);
  const eventKey = ctx.ids.next("event");
  const blocked = await ctx.service.blockPeer(
    peer,
    scopeFor(ctx.key, [peer]),
    ctx.clock.now(),
    { eventKey, values: { [recordIdLookupKey(eventKey, "friend_edge", peer)]: ctx.ids.next("edge") } },
  );
  if (!blocked.ok) return commandError(ctx, blocked.error);
  for (const op of blocked.value.delta.operations) {
    if (op.op === "tombstone" && op.record_kind === "outbound_request") await ctx.outbox.api.cancel(op.id);
  }
  await ctx.remember(peer);
  await ctx.timers.reconcile();
  await endFriendship(ctx, peer, removedAt, true);
  return { ok: true };
}

async function removeFriend(ctx: CoreContext, peer: PeerKey, keepChat = false): Promise<CommandResult> {
  // a waiting row alone has no edge to remove.
  if (await dropWaitingFriend(ctx, peer) && !(await ctx.readSender(peer)).edges.some(({ peer_key }) => peer_key === peer)) {
    return { ok: true };
  }
  const removedAt = await removalTime(ctx, peer);
  const removed = await ctx.service.removeFriend(peer, scopeFor(ctx.key, [peer]), removedAt ?? ctx.clock.now());
  if (!removed.ok) return commandError(ctx, removed.error);
  for (const op of removed.value.delta.operations) {
    if (op.op === "tombstone" && op.record_kind === "outbound_request") await ctx.outbox.api.cancel(op.id);
  }
  await endFriendship(ctx, peer, removedAt, keepChat);
  return { ok: true };
}

async function unblockPeer(ctx: CoreContext, peer: PeerKey): Promise<CommandResult> {
  const unblocked = await ctx.service.unblockPeer(peer, scopeFor(ctx.key, [peer]), ctx.clock.now());
  return unblocked.ok ? { ok: true } : commandError(ctx, unblocked.error);
}

export async function runCommand(
  ctx: CoreContext,
  command: CoreCommand,
): Promise<CommandResult> {
  switch (command.kind) {
    case "addFriend": return addFriend(ctx, command.peer, command.introduction);
    case "respondToRequest": return resolveRequest(ctx, command.requestId, command.action);
    case "block": return blockPeer(ctx, command.peer);
    case "unblock": return unblockPeer(ctx, command.peer);
    case "removeDevice":
    case "restoreDevice": {
      if (!ctx.devices) return refused("device operations are not configured");
      const result = await ctx.devices.changeOwn(command.kind, command.key, ctx.options.signer);
      if (result.ok) {
        if (result.removal && command.key !== ctx.options.signer.key) {
          try {
            await queueRemoval(ctx, result.removal);
          } catch (error) {
            ctx.emergent("device_removal_queue_failed", error instanceof Error ? error.message : String(error));
          }
        }
        ctx.options.onChange?.();
        return { ok: true };
      }
      return result;
    }
    case "editDeviceAppearance": {
      const devices = ctx.devices;
      if (!devices) return refused("device operations are not configured");
      return devices.serialize(ctx.key, async (): Promise<CommandResult> => {
        const { set } = await devices.readOwn();
        if (set?.retired || ![ctx.options.signer.key, command.key].every(key =>
          set?.devices.some(entry => entry.key === key && entry.status === "active"))) {
          return { ok: false, reason: "not_active", detail: "this device or the target is not active" };
        }
        // the app is stated only by the device itself, at its activity write.
        const edit = deviceAppearanceFields.omit({ app: true }).safeParse(command.appearance);
        if (!edit.success || (edit.data.label === undefined && edit.data.icon === undefined)) return refused("invalid device appearance");
        const row = await ctx.syncStore.writeAppearance(command.key, edit.data);
        if (row && ctx.sync) ctx.track(ctx.sync.push([row]));
        if (row) ctx.options.onChange?.();
        return { ok: true };
      });
    }
    case "remove": return removeFriend(ctx, command.peer, command.keepChat);
    case "updateProfile": return updateProfile(ctx, command.patch);
    case "setAlias":
      return editFriend(ctx, command.peer, (scope, now) => ctx.friends.setAlias(command.peer, command.alias, scope, now));
    case "addTag":
      return editFriend(ctx, command.peer, (scope, now) => ctx.friends.addTag(command.peer, command.tag, scope, now), command.tag);
    case "removeTag":
      return editFriend(ctx, command.peer, (scope, now) => ctx.friends.removeTag(command.peer, command.tag, scope, now));
    case "setPresenceAudience":
      await writeSettings(ctx, { presence: parsePresenceAudience(command.audience) });
      return { ok: true };
    case "setReachability":
      await writeSettings(ctx, { reachability: parseReachability(command.reachability) });
      return { ok: true };
    case "updateSettings": return updateSettings(ctx, command.patch);
  }
}

/**
 * a request we already resolved is answered with its recorded outcome, so a requester that
 * missed the first outcome learns it when it resends. returns true when it answered.
 */
export async function answerResolvedDuplicate(
  ctx: CoreContext,
  from: PeerKey,
  requestId: string,
): Promise<boolean | "suppressed"> {
  const snapshot = await ctx.read([from]);
  if (liveEdge(snapshot, from)?.status === "blocked") return false;
  const record = snapshot.pendingRequests.find((request) =>
    request.id === requestId && request.from.key === from && request.deleted_at == null &&
    (request.status === "accepted" || request.status === "rejected")
  );
  if (record === undefined) return false;
  if (await ctx.isIgnoredIdentity(from)) {
    ctx.requestSuppressed();
    return "suppressed";
  }
  await ctx.send(from, friendOutcomeBody({
    from: ctx.key,
    outcome: record.status as "accepted" | "rejected",
    profile: ctx.profile,
    requestId,
    resolvedAt: record.updated_at,
    requestDeadline: record.expires_at ?? null,
  }));
  return true;
}
