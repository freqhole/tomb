// budget frames by transport key, resolve their sender, and route admitted messages by kind.

import { DeviceHistoryTooLong, DeviceRulesTooNew } from "../../devices/replay/index.js";
import type { DeviceOp } from "../../devices/ops.js";
import { MAX_FRIEND_AUTHORITY } from "../../devices/schema.js";
import { agreesOnAvatar, isAvatarKind } from "../../avatar/messages.js";
import { isBarred } from "../../devices/resolve.js";
import { DeviceOpsOverQuota } from "../../devices/store.js";
import { fromBase64url } from "../../identity/foundation/base64url.js";
import { parsePeerKey, type PeerKey } from "../../identity/index.js";
import { decodeFriendzMessage, encodeMessage, MAX_FRAME_BYTES } from "../../protocol/codec.js";
import type {
  FriendAcceptMessage,
  FriendRejectMessage,
  FriendRemoveMessage,
  FriendRequestMessage,
} from "../../protocol/messages.js";
import { RELAY_ITEMS_FEATURE, type RelayItems } from "../../relay/messages.js";
import { friendRequestOutcomeEventToWire, incomingFriendRequestToWire } from "../../social/core/decision.js";
import { MAX_UNIX_MILLIS, type UnixMillis } from "../../social/core/primitives.js";
import { liveEdge } from "../../social/friend/edge.js";
import { verifyRemoval, type SocialOriginBinding } from "../../social/request/origin.js";
import type { SocialService } from "../../social/service/service.js";
import type { Stream } from "../../transport/ports.js";
import { MAX_SYNC_BYTES } from "../../sync/messages.js";
import { agreesOnLink, decodeLink } from "../../devices/link/wire.js";
import { offersSync } from "../../sync/session.js";
import { APP_DATA_MAX_BYTES } from "../apps.js";
import { answerAppAccess, answerFriendStatus } from "./app-access.js";
import { addressedApp, decodeAppData } from "./app-data.js";
import type { CoreContext, RelayExchange } from "./context.js";
import { targets } from "./devices/dial.js";
import { isFriend } from "./devices/directory.js";
import { agreedGroups } from "./groups/wire.js";
import { decisionIds, scopeFor } from "./ids.js";
import { capPending } from "./limits/pending.js";
import { answerResolvedDuplicate } from "./outbound.js";
import { outcomeEvent, requestEvent } from "./proof.js";
import { greetFriend, observeProfileRevision, profileReply, receiveProfile } from "./profile/index.js";
import { appRelaysInUse } from "./profile/relay-hubs.js";
import { answerMutuals, askMutuals } from "./profile/mutuals.js";
import { MUTUALS_TICKET_KEY } from "../../social/friend/mutuals.js";
import { MUTUALS_QUERY, MUTUALS_REPLY } from "../../social/friend/schema.js";
import { admitAppData, admitFrame, reachabilityFor } from "./reachability/inbound.js";
import { frameClass, frameType, messageClass } from "./reachability/frame.js";
import { hold, isRelayRequest, serve } from "./relay/hold.js";
import { agreesSealed, isSealTickets, MLS_KIND } from "./sealed/service.js";
import { answerDirectShare, directInboxHello, offersOnlyInbox } from "./shares.js";
import { refuses } from "./version/boundary.js";
import { FRIEND_OUTCOME_KIND, FRIEND_REQUEST_KIND, readFriendPayload } from "./relay/payload.js";
import {
  agrees, decodeWire, encodeWire, hello, isRelayMessage, RELAY_ADMISSION_FEATURE,
  RELAY_APP_INFO_FEATURE, RELAY_DELIVER_FEATURE, RELAY_PULL_FEATURE, type WireMessage,
} from "./relay/session.js";
import { ADMISSION_KIND } from "../../relay/admission/seal.js";

type FriendEvent = Parameters<SocialService["handleFriendRelay"]>[0];
const pendingCore = new WeakMap<CoreContext, Map<PeerKey, Promise<void>>>();

async function orderCore(ctx: CoreContext, device: PeerKey, kind: ReturnType<typeof frameClass>) {
  if (kind !== "friend_request" && kind !== "friend_outcome" && kind !== "heartbeat" && kind !== "device_ops") return;
  let devices = pendingCore.get(ctx);
  if (!devices) {
    devices = new Map();
    pendingCore.set(ctx, devices);
  }
  const queue = devices;
  const previous = queue.get(device);
  let done!: () => void;
  const current = new Promise<void>((resolve) => { done = resolve; });
  queue.set(device, current);
  await previous;
  return () => {
    if (queue.get(device) === current) queue.delete(device);
    done();
  };
}

/**
 * hands a friend event to the engine, direct or relayed: `sender` is the peer whose stream carried
 * it and `event.event.from` its author. a missing or failed origin proof is its own finding.
 */
async function handleFriend(
  ctx: CoreContext, sender: PeerKey, event: FriendEvent, proof: unknown, silent: boolean,
  authority: unknown, device?: PeerKey, item: string = event.event.requestId, quiet = false,
  direct?: { readonly apps?: unknown; readonly mutuals?: unknown }, usedHub = false,
): Promise<boolean | "suppressed"> {
  const { from, requestId } = event.event;
  const common = { immediateSender: sender, target: ctx.key };
  const binding: SocialOriginBinding = event.type === "incoming_friend_request"
    ? { ...common, kind: event.type, event: incomingFriendRequestToWire(event.event) }
    : { ...common, kind: event.type, event: friendRequestOutcomeEventToWire(event.event) };
  const verified = await ctx.verifyOrigin(proof, binding, authority, device);
  if (!verified) {
    const code = proof == null ? "friend_request_without_proof" : "friend_proof_invalid";
    if (!quiet) ctx.emergent(code, `a friend message was dropped: ${code}`, sender, item);
    return false;
  }
  if (!silent && event.type === "incoming_friend_request" &&
      (sender === from || isFriend(liveEdge(await ctx.readSender(sender), sender)?.status))) {
    const duplicate = await answerResolvedDuplicate(ctx, from, requestId);
    if (duplicate) return duplicate;
  }
  const result = await (silent ? ctx.silentService : ctx.service).handleFriendRelay(
    event,
    scopeFor(ctx.key, [...new Set([from, sender])]),
    sender,
    ctx.clock.now(),
    decisionIds({ eventKey: ctx.ids.next("event"), kind: event.type, peer: from, requestId }),
    { target: ctx.key, originProof: verified, directApps: direct?.apps, directMutuals: direct?.mutuals, usedHub },
  );
  if (!result.ok) {
    const { error } = result;
    if (error.code === "request_suppressed") {
      ctx.requestSuppressed();
      return "suppressed";
    }
    const code = error.code === "origin_proof" ? error.reason
      : event.type === "incoming_friend_request" ? "incoming_request_failed" : "outcome_failed";
    if (!quiet) ctx.emergent(code, ctx.describe(error), sender, item);
    return false;
  }
  if (!quiet && result.value.decision.delta.claim?.decision === "drop_expired") {
    ctx.emergent("friend_statement_expired", `a ${event.type} past its signed deadline was dropped`, sender, item);
  }
  for (const op of result.value.decision.delta.operations) {
    if (op.op !== "upsert" || op.record.kind !== "outbound_request") continue;
    const { id, to, status } = op.record.record;
    if (to.key !== null && status !== "pending") await ctx.outbox.delivered(id, "friend-request", to.key);
  }
  if (event.type === "incoming_friend_request") {
    // a dropped request leaves no row, so the peer is not added to what this peer reads.
    if (result.value.decision.delta.operations.length > 0) {
      await ctx.remember(from);
      await capPending(ctx);
      if (!silent) ctx.track(askMutuals(ctx));
    }
  } else if (event.event.outcome === "accepted") {
    ctx.sealed?.startSync(from);
    await ctx.conversation.line(from, "again");
    // a new friend should see us online without waiting for the next heartbeat.
    if (!silent) {
      ctx.track(ctx.presence.beatTo(from));
      ctx.track(greetFriend(ctx, from, device));
    }
  }
  return true;
}

async function onStatement(
  ctx: CoreContext,
  from: PeerKey,
  device: PeerKey,
  message: FriendRequestMessage | FriendAcceptMessage | FriendRejectMessage,
  admission: { silent: boolean; quiet: boolean },
  unresolved: boolean,
) {
  const request = message.type === "friend-request";
  if (message.requestId === undefined) {
    if (!admission.quiet) {
      ctx.emergent(request ? "friend_request_without_id" : "outcome_without_id",
        `a ${message.type} without a requestId was dropped`, from);
    }
    return false;
  }
  if (ctx.devices && (device !== from || message.authority !== undefined || message.signature?.by !== undefined)) {
    const claim = parsePeerKey(message.fromNodeId);
    if (!claim.ok || (!unresolved && claim.peer_key !== from)) {
      if (!admission.quiet) ctx.emergent("friend_proof_invalid", "invalid friend statement author", device);
      return false;
    }
    from = claim.peer_key;
    if (from === ctx.key) return false;
    if (unresolved && await reachabilityFor(ctx, from, request ? "friend_request" : "friend_outcome") === "drop") {
      if (!admission.quiet) ctx.inboundBudget.drop(device, request ? "friend_request" : "friend_outcome");
      return false;
    }
  }
  const event: FriendEvent = request
    ? { type: "incoming_friend_request", event: requestEvent(from, message.requestId, message) }
    : { type: "friend_request_outcome", event: outcomeEvent(from, message.requestId, message, ctx.clock.now()) };
  return await handleFriend(ctx, from, event, message.signature, admission.silent, message.authority, device,
    message.requestId, admission.quiet,
    request ? { apps: message.apps, mutuals: message.ext?.[MUTUALS_TICKET_KEY] } : undefined) === true;
}

/** verifies and applies each item a relay pushed; returns the ids this peer is done with. `pushed`: a
 * hub dialled this peer to deliver; only friend statements are read from it, and it may hand
 * them over like a used hub, on the author's origin signature. */
export async function receiveRelayItems(
  ctx: CoreContext, from: PeerKey, message: RelayItems, silent = false, pushed = false,
): Promise<string[]> {
  if (ctx.trace.active) {
    ctx.trace.emit({ kind: "delivered", items: message.items.map(({ id }) => id), peer: from, direction: "in" });
  }
  const taken: string[] = [];
  const waiting: (typeof message.items)[number][] = [];
  let recheck = 0;
  // a hub this peer has a role on may hand over first requests from non-friends.
  let usedHub: boolean | undefined = pushed || undefined;
  for (const entry of message.items) {
    const { id, kind, payload } = entry;
    if (pushed && kind !== FRIEND_REQUEST_KIND && kind !== FRIEND_OUTCOME_KIND) continue;
    if (kind === MLS_KIND) {
      if (await ctx.sealed?.receive(entry)) {
        taken.push(id);
        recheck = waiting.length;
      } else {
        waiting.push(entry);
      }
    } else if (kind !== FRIEND_REQUEST_KIND && kind !== FRIEND_OUTCOME_KIND) {
      ctx.emergent("relay_item_unknown", `a held item of kind ${kind} was dropped`, from, id);
      taken.push(id);
    } else {
      const bytes = fromBase64url(payload);
      const item = bytes && readFriendPayload(kind, bytes, from, ctx.key);
      if (item === undefined) ctx.emergent("friend_proof_invalid", "a held friend statement that does not parse was dropped", from, id);
      else {
        usedHub ??= (await appRelaysInUse(ctx)).some(({ key }) => key === from);
        if (await handleFriend(ctx, from, item.event, item.signature, silent, item.authority, undefined, id, false,
          undefined, usedHub)) taken.push(id);
      }
    }
  }
  // a later welcome or commit in this batch may have opened an earlier orphan.
  for (const entry of waiting.slice(0, recheck)) {
    if (await ctx.sealed?.receive(entry)) taken.push(entry.id);
  }
  return taken;
}

/** a friend that ended the friendship told this identity: end it here too, quietly. */
async function receiveRemoval(ctx: CoreContext, from: PeerKey, device: PeerKey, message: FriendRemoveMessage): Promise<boolean> {
  if (!message.signature || !await verifyRemoval(message.signature, from, ctx.key, message.removedAt, device)) {
    ctx.emergent("friend_remove_invalid", "a friend removal without a valid signature was dropped", from);
    return false;
  }
  if (!isFriend(liveEdge(await ctx.read([from]), from)?.status)) return false;
  const at = ctx.clock.now();
  const removed = await ctx.service.removeFriend(from, scopeFor(ctx.key, [from]), at);
  if (!removed.ok) throw new Error(ctx.describe(removed.error));
  await ctx.timers.reconcile();
  await ctx.conversation.line(from, "ended", at);
  ctx.options.onChange?.();
  return true;
}

async function onCore(
  ctx: CoreContext, from: PeerKey, device: PeerKey, message: WireMessage,
  admission: { silent: boolean; quiet: boolean }, unresolved: boolean,
): Promise<boolean> {
  if (message.type === "friend-request" || message.type === "friend-accept" || message.type === "friend-reject") {
    return onStatement(ctx, from, device, message, admission, unresolved);
  }
  if (message.type === "friend-remove") {
    if (admission.silent || !isFriend(liveEdge(await ctx.readSender(from), from)?.status)) return true;
    return receiveRemoval(ctx, from, device, message);
  }
  // the sender is the transport's peer; the node id and name inside a heartbeat are not used.
  if (message.type === "heartbeat") await ctx.presence.received(from, device);
  if (message.type === "profile-response") await receiveProfile(ctx, from, device, message);
  // friend-accept-ack and every other kind have no direct-friend handling in v0.
  return true;
}

/** an unexpected inbound failure; device history that needs newer rules gets its own code so the ui can ask for an update. */
const reportError = (ctx: CoreContext, error: unknown, peer?: PeerKey, item: string | null = null) => ctx.emergent(
  error instanceof DeviceRulesTooNew ? "device_rules_too_new" :
    error instanceof DeviceHistoryTooLong ? "device_history_too_long" :
      error instanceof DeviceOpsOverQuota ? "device_ops_over_quota" : "inbound_error",
  error instanceof Error ? error.message : String(error), peer, item);

const TAKEN_TIMEOUT_MS = 30_000;
const INCOMING_IDLE_LIMIT_MS = 180_000;
const READ_TIMED_OUT = Symbol("read timed out");

async function readWithin<T>(ctx: CoreContext, ms: number, pending: Promise<T>): Promise<T | typeof READ_TIMED_OUT> {
  let cancel = () => {};
  const timeout = new Promise<typeof READ_TIMED_OUT>((resolve) => {
    const due = Math.min(ctx.clock.now() + ms, MAX_UNIX_MILLIS) as UnixMillis;
    cancel = ctx.clock.schedule(due, () => resolve(READ_TIMED_OUT));
  });
  try {
    return await Promise.race([pending, timeout]);
  } finally {
    cancel();
  }
}

async function servePull(
  ctx: CoreContext, from: PeerKey, device: PeerKey, stream: Stream, frames: AsyncIterator<Uint8Array>, admissionPull = false,
  carried?: { readonly identity: PeerKey; readonly ops: readonly DeviceOp[] },
): Promise<boolean> {
  let timedOut = false;
  async function readReply() {
    try {
      const next = await frames.next();
      if (timedOut || next.done) return;
      if (!ctx.inboundBudget.allow(device)) {
        ctx.inboundBudget.drop(device, "unclassified");
        return;
      }
      const kind = frameClass(next.value);
      if (isBarred(await ctx.devices?.resolve(device))) {
        ctx.inboundBudget.drop(device, kind);
        return;
      }
      // the admission pull is silent: its taken reply admits nobody.
      if (!admissionPull && await admitFrame(ctx, device, from, kind) === undefined) return;
      if (kind === "relay_put") {
        ctx.emergent("relay_unexpected_put", "a relay-put on a pull stream was dropped");
        return;
      }
      const reply = decodeWire(next.value);
      return reply?.type === "haruspex:relay-taken" ? reply : undefined;
    } catch (error) {
      reportError(ctx, error, from);
    }
  }
  let pending = readReply();
  try {
    const session: RelayExchange = {
      send: (reply) => stream.send(encodeWire(reply)),
      async reply() {
        const reply = await readWithin(ctx, TAKEN_TIMEOUT_MS, pending);
        if (reply === READ_TIMED_OUT) {
          timedOut = true;
          return;
        }
        if (reply !== undefined) pending = readReply();
        return reply;
      },
    };
    await (admissionPull ? ctx.relay.serveAdmission(device, session)
      : carried !== undefined ? ctx.relay.servePull(carried.identity, device, session, carried.ops)
        : ctx.relay.servePull(from, device, session));
  } finally {
    stream.close();
    if (!timedOut) await pending;
  }
  return timedOut;
}

// a link hello is a bare hello; anything bigger is not decoded as one.
const MAX_LINK_HELLO_BYTES = 4 * 1024;

export async function handleStream(ctx: CoreContext, device: PeerKey, stream: Stream): Promise<void> {
  let agreed = false;
  let sealedAgreed = false;
  let avatarAgreed = false;
  let groupsAgreed = false;
  let avatarArrival = false;
  let bareHeartbeat = false;
  let relayAppInfo = false;
  /** the dedicated exchange that puts or pulls sealed admission copies: never an arrival. */
  let admissionSession = false;
  /** a relay hub delivering held first requests and answers: never an arrival. */
  let deliverSession = false;
  let inboxPeer: PeerKey | undefined;
  let arrived: PeerKey | undefined;
  /** signed history an unknown device opened with to claim its person for a relay pull. */
  let carried: { readonly identity: PeerKey; readonly ops: readonly DeviceOp[] } | undefined;
  let firstFrame = true;
  let handedOff = false;
  const frames = stream.frames()[Symbol.asyncIterator]();
  let timedOut = false;
  const read = async () => {
    const next = await readWithin(ctx, INCOMING_IDLE_LIMIT_MS, frames.next());
    if (next === READ_TIMED_OUT) {
      timedOut = true;
      return;
    }
    return next;
  };
  try {
    for (let next = await read(); next !== undefined && !next.done; next = await read()) {
      if (ctx.retired) return;
      const frame = next.value;
      let item: string | undefined;
      if (!ctx.inboundBudget.allow(device)) {
        ctx.inboundBudget.drop(device, "unclassified");
        return;
      }
      if (frame.byteLength > MAX_FRAME_BYTES) {
        ctx.inboundBudget.drop(device, "frame_oversize");
        if (inboxPeer !== undefined) return;
        continue;
      }
      const type = frameType(frame);
      if (inboxPeer !== undefined && (typeof type !== "string" || !type.startsWith("haruspex:relay-"))) return;
      const app = addressedApp(type);
      const friendStatusRequest = type === "haruspex:friend-status-request";
      const accessRequest = type === "haruspex:app-access-request" || friendStatusRequest;
      if (app !== undefined && frame.byteLength > APP_DATA_MAX_BYTES) {
        ctx.inboundBudget.drop(device, "app_data_oversize");
        continue;
      }
      const kind = messageClass(type);
      const release = await orderCore(ctx, device, kind);
      const opening = firstFrame;
      const sync = opening ? ctx.sync : undefined;
      firstFrame = false;
      let quiet = ctx.reachability === "nobody";
      let counted = false;
      let from = device;
      try {
        const openingHello = opening && kind === "hello";
        const resolved = (!quiet || (openingHello && frame.byteLength <= MAX_SYNC_BYTES))
          ? await ctx.devices?.resolve(device, accessRequest || app !== undefined || kind === "knock_outcome") : undefined;
        if (quiet && sync && resolved?.kind === "own_sibling") {
          const first = decodeWire(frame);
          if (first?.type === "hello" && offersSync(first)) {
            await sync.accept(device, stream, frames, first);
            return;
          }
        }
        if (!quiet && kind === "groups") {
          const sender = ctx.devices ? resolved?.kind === "friend" ? resolved.identity : undefined : device;
          if (groupsAgreed && sender !== undefined && !ctx.versions.refusal(sender)) {
            await ctx.groups.receive(sender, device, frame);
          }
          continue;
        }
        if (resolved?.kind === "removed" || (resolved?.kind === "suspended" && kind !== "device_ops")) {
          ctx.inboundBudget.drop(device, app === undefined ? kind : "app_data");
          return;
        }
        if (openingHello && frame.byteLength <= MAX_LINK_HELLO_BYTES) {
          const hello = decodeLink(frame);
          if (hello?.type === "hello" && agreesOnLink(hello)) {
            // the link owns an accepted stream from here: the users may take minutes to compare words.
            handedOff = hello.nodeId === device && ctx.links?.intake(device, stream, hello, frames) !== undefined;
            if (!handedOff) ctx.inboundBudget.drop(device, "link_request");
            return;
          }
        }
        if (quiet) {
          ctx.inboundBudget.drop(device, kind);
          return;
        }
        if (accessRequest || type === "haruspex:app-access-reply" || type === "haruspex:friend-status-reply") {
          if (accessRequest && resolved?.kind !== "own_sibling") {
            // a friend's linked device announced its history first and resolves to its person;
            // an unproven or barred sender names no person, so it hears no rather than nothing.
            const person = resolved === undefined ? device : resolved.kind === "friend" ? resolved.identity : undefined;
            if (friendStatusRequest) await answerFriendStatus(ctx, device, person, frame, stream);
            else await answerAppAccess(ctx, device, person, frame, stream);
          }
          return;
        }
        if (type === MUTUALS_QUERY || type === MUTUALS_REPLY) {
          if (type === MUTUALS_QUERY && opening && resolved?.kind !== "own_sibling") {
            const person = resolved === undefined ? device : resolved.kind === "friend" ? resolved.identity : undefined;
            await answerMutuals(ctx, device, person, frame, stream);
          }
          return;
        }
        if (sync && (resolved?.kind === "own_sibling" || ctx.reachability === "open")
            && frame.byteLength <= MAX_SYNC_BYTES && kind === "hello") {
          const first = decodeWire(frame);
          if (first?.type === "hello" && offersSync(first)) {
            await sync.accept(device, stream, frames, first);
            return;
          }
        }
        const sibling = resolved?.kind === "own_sibling";
        if (sibling && kind !== "device_ops" && kind !== "hello" && kind !== "profile"
            && kind !== "other" && kind !== "relay_items") return;
        if (resolved?.kind === "friend") from = resolved.identity;
        if (inboxPeer !== undefined && (sibling || from !== inboxPeer)) return;
        if (app !== undefined) {
          if (sibling) from = ctx.key;
          if (!await admitAppData(ctx, app, from, device, sibling)) {
            ctx.inboundBudget.drop(device, "app_data");
            return;
          }
          const data = decodeAppData(frame);
          if (data === undefined) {
            ctx.emergent("unsupported_message", "a frame that is not a supported core message was ignored", from);
          } else {
            const outcome = ctx.appData.deliver(from, app, data.body);
            if (outcome !== "delivered") ctx.inboundBudget.drop(device, outcome);
          }
          continue;
        }
        if (kind === "knock_request" || kind === "knock_outcome") {
          const message = decodeWire(frame);
          if (from === ctx.key || (message?.type !== "knock-request" && message?.type !== "knock-outcome") ||
              messageClass(message.type) !== kind ||
              (message.type === "knock-outcome" && !(await targets(ctx, from)).includes(device)) ||
              await refuses(ctx, from, message.type, stream, true, message.knockId) ||
              !await ctx.knocksAccess.receive(from, message, stream)) {
            ctx.inboundBudget.drop(device, kind);
            return;
          }
          continue;
        }
        const unresolved = resolved?.kind === "unknown";
        quiet = unresolved && ctx.reachability === "friends";
        const candidate = quiet && (kind === "friend_request" || kind === "friend_outcome" || kind === "device_ops")
          ? decodeWire(frame) : undefined;
        const hasProof = candidate?.type === "haruspex:device-ops" ||
          (candidate !== undefined && "authority" in candidate && (candidate.authority?.length ?? 0) > 0);
        const message = candidate ?? decodeWire(frame);
        const wantsRelayInfo = openingHello && message?.type === "hello" &&
          message.capabilities.features?.[RELAY_APP_INFO_FEATURE] === 1 &&
          (message.capabilities.features?.[RELAY_ITEMS_FEATURE] ?? 0) >= 2;
        const relayAppInfoPeer = resolved?.kind === "unknown" ||
          (!ctx.devices && liveEdge(await ctx.readSender(from), from)?.status !== "blocked");
        const relayAppInfoHello = wantsRelayInfo && !sibling && ctx.reachability === "friends" && relayAppInfoPeer;
        const relayInfoRequest = relayAppInfo && message?.type === "haruspex:relay-info";
        // an applicant hands a sealed request to a relay hub it may not know, and an authority
        // pulls the copies addressed to it; neither exchange admits the dialler as a contact.
        const admissionHello = openingHello && !sibling && message?.type === "hello" &&
          message.capabilities.features?.[RELAY_ADMISSION_FEATURE] === 1 &&
          (message.capabilities.features?.[RELAY_ITEMS_FEATURE] ?? 0) >= 2;
        const admissionPut = admissionSession && message?.type === "haruspex:relay-put" && message.kind === ADMISSION_KIND;
        // a relay hub delivering held first requests and answers is not admitted as a contact
        // either; only the items exchange runs on it.
        const deliverHello = openingHello && !sibling && !admissionHello && message?.type === "hello" &&
          message.capabilities.features?.[RELAY_DELIVER_FEATURE] === 1 &&
          (message.capabilities.features?.[RELAY_ITEMS_FEATURE] ?? 0) >= 2;
        const deliverItems = deliverSession && message?.type === "haruspex:relay-items";
        const deliverExchange = deliverHello || deliverItems;
        if ((admissionHello || admissionPut || deliverExchange) &&
            liveEdge(await ctx.readSender(from), from)?.status === "blocked") {
          ctx.inboundBudget.drop(device, kind);
          return;
        }
        const admission = sibling ? { silent: true, quiet: true }
          : relayAppInfoHello || relayInfoRequest || admissionHello || admissionPut || deliverExchange
            ? { silent: true, quiet: true }
            : await admitFrame(ctx, device, from, kind, quiet ? hasProof ? "proved_payload" : "unproved" : undefined);
        if (admission === undefined) return;
        counted = quiet;
        if (relayAppInfoHello) relayAppInfo = true;
        if (admissionHello) admissionSession = true;
        if (deliverHello) deliverSession = true;
        if (sibling && kind === "profile" && !isAvatarKind(message?.type)) return;
        // a sibling's sealed frames: the ticket exchange and its own sealed items.
        const sealedFrame = isSealTickets(message) || (message?.type === "haruspex:relay-items"
          && message.items.every((each) => each.kind === MLS_KIND));
        if (sibling && (kind === "other" || kind === "relay_items") && !sealedFrame) return;
        if (sibling && kind === "hello" &&
            (message?.type !== "hello" || !agreesOnAvatar(message.capabilities.features))) return;
        if (message !== undefined && messageClass(message.type) !== kind) {
          ctx.inboundBudget.drop(device, kind);
          return;
        }
        if (message !== undefined && !sibling && await refuses(ctx, from, message.type, stream, admission.quiet,
          "requestId" in message ? message.requestId ?? null : null)) return;
        if (inboxPeer !== undefined) {
          if (!admission.silent && message !== undefined && isRelayMessage(message)) {
            await answerDirectShare(ctx, inboxPeer, stream, message);
          }
          return;
        } else if (message === undefined) {
          ctx.emergent("unsupported_message", "a frame that is not a supported core message was ignored", from);
        } else if (message.type === "haruspex:device-ops") {
          if (resolved !== undefined) {
            if (await ctx.deviceExchange?.receive(device, resolved, message, stream, opening)) {
              if (ctx.retired) return;
              await ctx.presence.prune(message.identity);
            } else if (opening && resolved.kind === "unknown" && message.identity !== device &&
                message.ops.length <= MAX_FRIEND_AUTHORITY) {
              // held for this session only and checked at the pull; never stored.
              carried = { identity: message.identity, ops: message.ops };
            } else if (!admission.quiet) {
              ctx.inboundBudget.drop(device, kind);
            }
          }
        } else if (message.type === "hello") {
          const features = message.capabilities.features;
          if (openingHello && !sibling && !admission.silent && message.v === 1 && offersOnlyInbox(features)) {
            inboxPeer = from;
            ctx.versions.observe(from, message.capabilities);
            await stream.send(encodeWire(directInboxHello(ctx, "hello-ok")));
            continue;
          }
          agreed = agrees(ctx, features);
          sealedAgreed = ctx.sealed !== undefined && agreesSealed(features);
          avatarAgreed = agreesOnAvatar(features);
          groupsAgreed = agreedGroups(features) !== undefined;
          if (!sibling) ctx.versions.observe(from, message.capabilities);
          const answer = await hello(ctx, "hello-ok", device, { deliver: deliverSession });
          if (ctx.reachability === "nobody") return;
          await stream.send(encodeWire(answer));
          if (!wantsRelayInfo && !admissionSession && !deliverSession && agreed) {
            ctx.track(ctx.relay.refreshAppsForRelay(from));
          }
          if (avatarAgreed) ctx.track(ctx.avatars.observe(device, message));
          if (sealedAgreed && (!admission.silent || sibling)) ctx.sealed?.startSync(sibling ? ctx.key : from);
          if (!admission.silent) ctx.track(observeProfileRevision(ctx, device, message.capabilities.profileRevision));
          // a discovery greeting alone is not an arrival.
          if (!sibling && !wantsRelayInfo && !admissionSession && !deliverSession &&
              (message.capabilities.profileRevision === undefined ||
              answer.capabilities.profileRevision !== undefined)) arrived = from;
          if (!sibling && !deliverSession && agreed && features?.[RELAY_PULL_FEATURE] === 1) {
            if (await refuses(ctx, from, RELAY_PULL_FEATURE, stream, admission.quiet)) return;
            const claim = carried !== undefined && from === device && !admissionSession &&
              await ctx.relay.provesCarried(carried.identity, device, carried.ops) ? carried : undefined;
            timedOut = await servePull(ctx, from, device, stream, frames, admissionSession, claim);
            return;
          }
        } else if (isSealTickets(message)) {
          if (!sealedAgreed) return;
          await ctx.sealed?.answer(sibling ? ctx.key : from, device, stream, message);
        } else if (isAvatarKind(message.type)) {
          if (avatarAgreed && message.type === "haruspex:avatar-request" && (!admission.silent || sibling)) {
            const reply = await ctx.avatars.reply(device, message);
            if (ctx.reachability !== "nobody") await stream.send(encodeWire(reply));
          }
        } else if (!isRelayMessage(message)) {
          if (ctx.trace.active && "requestId" in message) item = message.requestId;
          const handled = await onCore(ctx, from, device, message, admission, unresolved);
          if (handled) await ctx.devices?.adopt(from);
          if (message.type === "profile-request" && !admission.silent) {
            const reply = await profileReply(ctx, from);
            if (reply && ctx.reachability !== "nobody") await stream.send(encodeMessage(decodeFriendzMessage(reply)));
          }
          if (handled && !admission.silent && !unresolved) {
            arrived = from;
            avatarArrival ||= message.type !== "profile-request" && message.type !== "profile-response";
            bareHeartbeat ||= opening && message.type === "heartbeat" && !ctx.options.transport.subscribeReachable;
          }
        } else if (deliverSession && isRelayMessage(message)) {
          if (message.type !== "haruspex:relay-items") return;
          const ids = await receiveRelayItems(ctx, from, message, true, true);
          if (!ids.length) return;
          await stream.send(encodeWire({ type: "haruspex:relay-taken", v: 1, ids }));
        } else if (!agreed && !(sealedAgreed && sealedFrame)) {
          ctx.emergent("relay_not_agreed", `a ${message.type} on a stream that did not agree on relay-items was dropped`, from);
        } else if (message.type === "haruspex:relay-put") {
          const ack = await hold(ctx, from, message);
          if (ack === undefined) return;
          await stream.send(encodeWire(ack));
          if (!admissionSession) arrived = from;
        } else if (message.type === "haruspex:relay-items") {
          const ids = await receiveRelayItems(ctx, from, message);
          if (!ids.length) return;
          await stream.send(encodeWire({ type: "haruspex:relay-taken", v: 1, ids }));
          arrived = from;
        } else if (isRelayRequest(message)) {
          if (admission.silent && !(relayAppInfo && message.type === "haruspex:relay-info")) continue;
          const reply = await serve(ctx, from, device, message);
          if (reply !== undefined) await stream.send(encodeWire(reply));
          // provider discovery is not an arrival: it must not push held items or retry anything.
          if (message.type !== "haruspex:relay-info") arrived = from;
        }
      } catch (error) {
        if (quiet) {
          if (!counted) ctx.inboundBudget.drop(device, kind);
        }
        else reportError(ctx, error, from, item);
        if (inboxPeer !== undefined) return;
      } finally {
        release?.();
      }
    }
  } finally {
    if (!handedOff) {
      stream.close();
      if (!timedOut) await frames.return?.();
    }
  }
  // an admitted stream proves this peer is reachable.
  if (ctx.retired || arrived === undefined) return;
  try {
    if (!await admitArrival(ctx, device, arrived)) return;
    if (avatarArrival) ctx.track(ctx.avatars.arrived(device, bareHeartbeat));
    await ctx.deviceExchange?.announce(arrived, device);
    await ctx.timers.reconcile();
    await ctx.outbox.reachable(arrived);
    ctx.track(ctx.knocksAccess.arrived(arrived));
    await ctx.relay.arrived(arrived, device);
  } catch (error) {
    reportError(ctx, error);
  }

  async function admitArrival(ctx: CoreContext, device: PeerKey, from: PeerKey) {
    if (ctx.reachability === "nobody") return false;
    const sender = await ctx.devices?.resolve(device);
    return sender === undefined || (sender.kind === "friend" && sender.identity === from)
      || (sender.kind === "unknown" && from === device && ctx.reachability === "open");
  }
}
