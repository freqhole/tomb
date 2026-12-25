// the bytes held for a friend statement: the exact statement object the author signed and the
// signature, as utf-8 json. a reader rebuilds the engine event from the statement's own fields only
// (no avatar, no via, no vouchers), so nothing a relay adds can reach the engine.

import { z } from "zod";

import type { DeviceOp } from "../../../devices/ops.js";
import type { FriendSignature } from "../../../devices/wire.js";
import type { PeerKey } from "../../../identity/index.js";
import { canonicalJson } from "../../../record/canonical.js";
import {
  FriendRequestOutcomeEventSchema,
  IncomingFriendRequestSchema,
  friendRequestOutcomeEventToWire,
  incomingFriendRequestToWire,
} from "../../../social/core/decision.js";
import { statement, statementBytes, type SocialOriginBinding } from "../../../social/request/origin.js";
import { inlineTickets } from "../../../social/request/tickets.js";
import { MAX_RELAY_PAYLOAD_BYTES } from "../../../relay/messages.js";
import type { SocialService } from "../../../social/service/service.js";

export const FRIEND_REQUEST_KIND = "haruspex:friend-request";
export const FRIEND_OUTCOME_KIND = "haruspex:friend-outcome";

export interface FriendItem {
  readonly event: Parameters<SocialService["handleFriendRelay"]>[0];
  readonly binding: SocialOriginBinding;
  readonly signature: unknown;
  readonly authority?: unknown;
  /** the unsigned seal ticket bundles riding outside the statement, unchecked: the carrier check reads them. */
  readonly tickets?: unknown;
}

const fields = z.record(z.string(), z.unknown());
const PayloadSchema = z.object({
  statement: fields, signature: z.unknown(), authority: z.unknown().optional(), tickets: z.unknown().optional(),
});

export function friendKind(binding: SocialOriginBinding): string {
  return binding.kind === "incoming_friend_request" ? FRIEND_REQUEST_KIND : FRIEND_OUTCOME_KIND;
}

/**
 * the held bytes of a friend statement. the optional `tickets` ride outside the statement, trimmed
 * (in their carried order of suites) to what still fits the relay cap; the rest follows by the
 * direct exchange.
 */
export function friendPayload(
  binding: SocialOriginBinding,
  signature: FriendSignature,
  authority?: readonly DeviceOp[],
  tickets: readonly unknown[] = [],
): Uint8Array {
  const payload = { statement: statement(binding), signature, authority };
  const bytes = new TextEncoder().encode(JSON.stringify(payload));
  const room = Math.max(0, MAX_RELAY_PAYLOAD_BYTES - bytes.length - ',"tickets":'.length);
  const inlined = inlineTickets(tickets, null, room);
  if (inlined.length === 0) return bytes;
  return new TextEncoder().encode(JSON.stringify({ ...payload, tickets: inlined }));
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}

function itemFrom(
  kind: string,
  signed: Record<string, unknown>,
  sender: PeerKey,
  target: PeerKey,
): Omit<FriendItem, "signature"> | undefined {
  const relayed = signed.from !== sender;
  if (kind === FRIEND_REQUEST_KIND) {
    const intro = fields.parse(signed.introduction);
    const event = IncomingFriendRequestSchema.parse({
      request_id: signed.request_id,
      from: signed.from,
      introduction: {
        name: intro.name, bio: intro.bio, accent: intro.accent, message: intro.message,
        avatar: null, via: null, vouched_by: null,
      },
      sent_at: signed.sent_at,
      expires_at: signed.expires_at,
      relayed_by: relayed ? sender : null,
      source: relayed ? "relayed" : "direct",
    });
    return {
      event: { type: "incoming_friend_request", event },
      binding: { kind: "incoming_friend_request", immediateSender: sender, target, event: incomingFriendRequestToWire(event) },
    };
  }
  if (kind !== FRIEND_OUTCOME_KIND) return undefined;
  const event = FriendRequestOutcomeEventSchema.parse({
    request_id: signed.request_id,
    from: signed.from,
    resolved_by: signed.from,
    outcome: signed.outcome,
    resolved_at: signed.resolved_at,
    request_deadline: signed.request_deadline,
    profile: signed.profile,
  });
  return {
    event: { type: "friend_request_outcome", event },
    binding: { kind: "friend_request_outcome", immediateSender: sender, target, event: friendRequestOutcomeEventToWire(event) },
  };
}

/**
 * the friend event a held payload stands for when `sender` hands it to `target`, or undefined when
 * the kind is not a friend kind or the payload is not exactly a statement in canonical form.
 */
export function readFriendPayload(
  kind: string,
  payload: Uint8Array,
  sender: PeerKey,
  target: PeerKey,
): FriendItem | undefined {
  try {
    const parsed = PayloadSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)));
    const item = itemFrom(kind, parsed.statement, sender, target);
    if (item === undefined || !sameBytes(statementBytes(item.binding), canonicalJson(parsed.statement))) {
      return undefined;
    }
    return {
      ...item, signature: parsed.signature, authority: parsed.authority,
      ...(parsed.tickets !== undefined ? { tickets: parsed.tickets } : {}),
    };
  } catch {
    return undefined;
  }
}
