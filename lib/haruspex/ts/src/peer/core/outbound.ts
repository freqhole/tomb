// the commands a user gives this peer, and the answer to a request that was already resolved.

import type { PeerKey } from "../../identity/index.js";
import { liveEdge } from "../../social/edge.js";
import { recordIdLookupKey } from "../../social/decision.js";
import type { SocialError } from "../../social/contracts.js";
import { RequestIdSchema } from "../../social/primitives.js";
import { friendOutcomeBody } from "../../social/wire-messages.js";
import type { CoreContext } from "./context.js";
import { decisionIds, scopeFor } from "./ids.js";

export type CommandResult = { readonly ok: true } | {
  readonly ok: false;
  readonly reason: "refused" | "failed";
  readonly detail: string;
};

export type CoreCommand =
  | { kind: "addFriend"; peer: PeerKey; introduction?: string }
  | { kind: "respondToRequest"; requestId: string; action: "accept" | "decline" | "block" }
  | { kind: "block" | "remove" | "unblock"; peer: PeerKey };

const refused = (detail: string): CommandResult => ({ ok: false, reason: "refused", detail });

function commandError(ctx: CoreContext, error: SocialError): CommandResult {
  return { ok: false, reason: error.code === "store" ? "failed" : "refused", detail: ctx.describe(error) };
}

async function addFriend(ctx: CoreContext, to: PeerKey, introduction?: string): Promise<CommandResult> {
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
  const event = resolved.value.outcome;
  const delivered = await ctx.send(peer, friendOutcomeBody({
    from: ctx.key,
    outcome,
    profile: ctx.profile,
    requestId: pending.id,
    resolvedAt: event.resolvedAt,
    requestDeadline: event.requestDeadline,
  }));
  if (!delivered) {
    // the requester learns the outcome when it resends the request and we answer the duplicate.
    ctx.emergent("outcome_unsent", `the ${outcome} outcome for ${pending.id} was not delivered`);
  }
  await ctx.timers.reconcile();
  return { ok: true };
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
    case "remove": return removeFriend(ctx, command.peer);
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
