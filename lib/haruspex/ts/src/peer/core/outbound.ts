// the commands a user gives this peer, and the answer to a request that was already resolved.

import type { PeerKey } from "../../identity/index.js";
import { liveEdge } from "../../social/friend/edge.js";
import { normalizeTag } from "../../social/friend/labels.js";
import { recordIdLookupKey } from "../../social/core/decision.js";
import type { Decision, Result, SocialError, SocialScope } from "../../social/core/contracts.js";
import { checkLimit, type LimitReached } from "../../social/core/limits.js";
import { parsePresenceAudience, type PresenceAudience } from "../../social/profile/presence.js";
import { parseReachability, type Reachability } from "../../social/profile/reachability.js";
import { RequestIdSchema, type UnixMillis } from "../../social/core/primitives.js";
import { friendOutcomeBody } from "../../social/request/wire.js";
import type { CoreContext } from "./context.js";
import { isFriend, type DeviceChangeResult } from "./devices/directory.js";
import { decisionIds, scopeFor } from "./ids.js";
import { countLimits } from "./limits/count.js";
import { updateProfile } from "./profile/index.js";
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
  | { kind: "respondToRequest"; requestId: string; action: "accept" | "decline" | "block" }
  | { kind: "block" | "remove" | "unblock"; peer: PeerKey }
  | { kind: "setAlias"; peer: PeerKey; alias: string | null }
  | { kind: "addTag" | "removeTag"; peer: PeerKey; tag: string }
  | { kind: "setPresenceAudience"; audience: PresenceAudience }
  | { kind: "setReachability"; reachability: Reachability }
  | { kind: "updateSettings"; patch: SettingsPatch }
  | { kind: "updateProfile"; patch: ProfilePatch }
  | { kind: "removeDevice" | "restoreDevice"; key: PeerKey };

const refused = (detail: string): CommandResult => ({ ok: false, reason: "refused", detail });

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
  let sendFailure: string | undefined;
  const service = ctx.createService((error) => {
    sendFailure = error instanceof Error ? error.message : String(error);
  });
  const sent = await service.sendFriendRequest(
    { to, introduction: { ...ctx.intro, message: introduction ?? null } },
    scopeFor(ctx.key, [to]),
    ctx.clock.now(),
    decisionIds({ eventKey, kind: "send_friend_request", peer: to, requestId }),
  );
  if (!sent.ok) return commandError(ctx, sent.error);
  if (sent.value.outcome.kind === "refused") {
    return refused(`cannot add this peer: ${sent.value.outcome.reason}`);
  }
  await ctx.remember(to);
  await ctx.timers.reconcile();
  return sendFailure === undefined ? { ok: true } : { ok: false, reason: "failed", detail: sendFailure };
}

async function resolveRequest(
  ctx: CoreContext,
  requestId: string,
  action: "accept" | "decline" | "block",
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
  const outcome = action === "accept" ? "accepted" : "rejected";
  const resolved = await ctx.service.resolveFriendRequest(
    {
      requestId: RequestIdSchema.parse(pending.id),
      peer,
      outcome,
      resolverProfile: { name: ctx.profile.name, bio: ctx.profile.bio ?? undefined },
    },
    scopeFor(ctx.key, [peer]),
    now,
    decisionIds({
      eventKey: ctx.ids.next("event"),
      kind: "resolve_request",
      peer,
      requestId: pending.id,
    }),
  );
  if (!resolved.ok) return commandError(ctx, resolved.error);
  if (outcome === "accepted") await ctx.devices?.adopt(peer);
  const event = resolved.value.outcome;
  const delivered = await ctx.send(peer, friendOutcomeBody({
    from: ctx.key,
    outcome,
    profile: ctx.profile,
    requestId: pending.id,
    resolvedAt: event.resolvedAt,
    requestDeadline: event.requestDeadline,
  }), true);
  if (delivered === "failed") {
    // the outbox keeps it for when the requester shows up, and a resent request is answered again.
    ctx.emergent("outcome_unsent", `the ${outcome} outcome for ${pending.id} was not delivered`);
  }
  if (outcome === "accepted") ctx.track(ctx.presence.beatTo(peer));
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
  const eventKey = ctx.ids.next("event");
  const blocked = await ctx.service.blockPeer(
    peer,
    scopeFor(ctx.key, [peer]),
    ctx.clock.now(),
    { eventKey, values: { [recordIdLookupKey(eventKey, "friend_edge", peer)]: ctx.ids.next("edge") } },
  );
  if (!blocked.ok) return commandError(ctx, blocked.error);
  await ctx.remember(peer);
  await ctx.timers.reconcile();
  return { ok: true };
}

async function removeFriend(ctx: CoreContext, peer: PeerKey): Promise<CommandResult> {
  const removed = await ctx.service.removeFriend(peer, scopeFor(ctx.key, [peer]), ctx.clock.now());
  return removed.ok ? { ok: true } : commandError(ctx, removed.error);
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
      if (result.ok) ctx.options.onChange?.();
      return result;
    }
    case "remove": return removeFriend(ctx, command.peer);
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
): Promise<boolean> {
  const snapshot = await ctx.read([from]);
  if (liveEdge(snapshot, from)?.status === "blocked") return false;
  const record = snapshot.pendingRequests.find((request) =>
    request.id === requestId && request.from.key === from && request.deleted_at == null &&
    (request.status === "accepted" || request.status === "rejected")
  );
  if (record === undefined) return false;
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
