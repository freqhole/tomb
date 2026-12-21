// the commands a user gives this peer, and the answer to a request that was already resolved.

import type { PeerKey } from "../../identity/index.js";
import { liveEdge } from "../../social/edge.js";
import { recordIdLookupKey } from "../../social/decision.js";
import { friendOutcomeBody } from "../../social/wire-messages.js";
import type { CoreContext } from "./context.js";
import { decisionIds, scopeFor } from "./ids.js";

type CommandResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

const fail = (error: string): CommandResult => ({ ok: false, error });

async function addFriend(ctx: CoreContext, to: PeerKey): Promise<CommandResult> {
  const requestId = ctx.ids.next("request");
  const eventKey = ctx.ids.next("event");
  const sent = await ctx.service.sendFriendRequest(
    { to, introduction: ctx.intro },
    scopeFor(ctx.key, [to]),
    ctx.clock.now(),
    decisionIds({ eventKey, kind: "send_friend_request", peer: to, requestId }),
  );
  if (!sent.ok) return fail(ctx.describe(sent.error));
  if (sent.value.outcome.kind === "refused") {
    return fail(`cannot add this peer: ${sent.value.outcome.reason}`);
  }
  await ctx.remember(to);
  await ctx.timers.reconcile();
  return { ok: true };
}

async function resolveRequest(
  ctx: CoreContext,
  peer: PeerKey,
  outcome: "accepted" | "rejected",
): Promise<CommandResult> {
  const snapshot = await ctx.read([peer]);
  const pending = snapshot.pendingRequests.find((request) =>
    request.from.key === peer && request.status === "pending" && request.deleted_at == null
  );
  if (pending === undefined) return fail("no pending request from that peer");
  const resolved = await ctx.service.resolveFriendRequest(
    {
      requestId: pending.id as never,
      peer,
      outcome,
      resolverProfile: { name: ctx.profile.name, bio: ctx.profile.bio ?? undefined },
    },
    scopeFor(ctx.key, [peer]),
    ctx.clock.now(),
    decisionIds({
      eventKey: ctx.ids.next("event"),
      kind: "resolve_request",
      peer,
      requestId: pending.id,
    }),
  );
  if (!resolved.ok) return fail(ctx.describe(resolved.error));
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
  if (!blocked.ok) return fail(ctx.describe(blocked.error));
  await ctx.remember(peer);
  await ctx.timers.reconcile();
  return { ok: true };
}

async function removeFriend(ctx: CoreContext, peer: PeerKey): Promise<CommandResult> {
  const removed = await ctx.service.removeFriend(peer, scopeFor(ctx.key, [peer]), ctx.clock.now());
  return removed.ok ? { ok: true } : fail(ctx.describe(removed.error));
}

async function unblockPeer(ctx: CoreContext, peer: PeerKey): Promise<CommandResult> {
  const unblocked = await ctx.service.unblockPeer(peer, scopeFor(ctx.key, [peer]), ctx.clock.now());
  return unblocked.ok ? { ok: true } : fail(ctx.describe(unblocked.error));
}

const COMMANDS = ["addFriend", "acceptRequest", "declineRequest", "block", "unblock", "removeFriend"];

/** runs one scenario command; `to`, `from` and `peer` accept a cast name or a key. */
export async function runCommand(
  ctx: CoreContext,
  command: string,
  args: Readonly<Record<string, unknown>>,
): Promise<CommandResult> {
  if (!COMMANDS.includes(command)) return fail(`unknown command: ${command}`);
  const argument = command === "addFriend"
    ? "to"
    : command === "block" || command === "unblock" || command === "removeFriend" ? "peer" : "from";
  const peer = ctx.resolvePeer(args[argument]);
  if (peer === undefined) return fail(`unknown peer for ${argument}`);
  try {
    switch (command) {
      case "addFriend": return await addFriend(ctx, peer);
      case "acceptRequest": return await resolveRequest(ctx, peer, "accepted");
      case "declineRequest": return await resolveRequest(ctx, peer, "rejected");
      case "block": return await blockPeer(ctx, peer);
      case "unblock": return await unblockPeer(ctx, peer);
      default: return await removeFriend(ctx, peer);
    }
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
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
