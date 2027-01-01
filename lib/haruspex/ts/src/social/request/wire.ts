// builds the json bodies of the direct friend messages. the shapes mirror the protocol wire
// types (rust is the source of the generated schemas); this module stays free of protocol
// imports so the social engine does not depend on the codec, and tests decode every body
// through the codec to keep the two in step.

import type { PeerKey } from "../../identity/index.js";
import type { Introduction } from "../core/decision.js";
import type { JsonValue } from "../policy/validate.js";
import { FRIEND_TICKETS_MAX_BYTES, inlineTickets, ticketCount } from "./tickets.js";

export type WireBody = { [key: string]: JsonValue };

/** the profile fields a direct message may carry; a missing profile sends an empty name. */
export interface SenderProfile {
  readonly name: string;
  readonly bio?: string | null;
  readonly avatar?: string | null;
  readonly accent?: number | null;
}

function profileFields(profile: SenderProfile | null): WireBody {
  const fields: WireBody = { fromUsername: profile?.name ?? "" };
  if (profile?.bio != null) fields.bio = profile.bio;
  // the direct wire carries only inline avatars; a content-addressed avatar is not sent.
  if (profile?.avatar != null && !profile.avatar.startsWith("blake3:")) {
    fields.avatarDataUrl = profile.avatar;
  }
  if (profile?.accent != null) fields.accentColor = profile.accent;
  return fields;
}

export interface FriendRequestBodyInput {
  readonly from: PeerKey;
  readonly introduction: Introduction;
  readonly requestId: string;
  readonly sentAt: number;
  readonly expiresAt: number;
}

export const REQUEST_INTRODUCTION_KEY = "haruspex.request_introduction";
export const REQUEST_INTRO_MAX_CHARS = 1_000;

export function validRequestIntro(message: unknown): message is string {
  if (typeof message !== "string") return false;
  let length = 0;
  for (const scalar of message) {
    const code = scalar.codePointAt(0)!;
    if (++length > REQUEST_INTRO_MAX_CHARS || (code >= 0xd800 && code <= 0xdfff)) return false;
  }
  return true;
}

export function outboundIntroduction(request: { readonly extra: Record<string, unknown> }): string | undefined {
  const message = request.extra[REQUEST_INTRODUCTION_KEY];
  return typeof message === "string" ? message : undefined;
}

export const APP_CLAIM_MAX = 8;
export const APP_CLAIM_ID_MAX_CHARS = 64;
export const REQUEST_APPS_KEY = "haruspex.request_apps";

function validAppId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 2 * APP_CLAIM_ID_MAX_CHARS &&
    [...id].length <= APP_CLAIM_ID_MAX_CHARS;
}

export function requestApps(hint: unknown): string[] {
  return Array.isArray(hint) ? [...new Set(hint.slice(0, APP_CLAIM_MAX).filter(validAppId))] : [];
}

/**
 * the app ids a friend request claims: the locally registered apps with a short id, sorted and
 * capped. the one place that decides what is claimed, so a later settings switch can gate it.
 */
export function claimedApps(registry: readonly { readonly app: string }[]): string[] {
  const ids = registry.map(({ app }) => app).filter(validAppId);
  return [...new Set(ids)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).slice(0, APP_CLAIM_MAX);
}

export function friendRequestBody(input: FriendRequestBodyInput): WireBody {
  const body: WireBody = {
    type: "friend-request",
    v: 1,
    fromNodeId: input.from,
    ...profileFields(input.introduction),
    requestId: input.requestId,
    sentAt: input.sentAt,
    expiresAt: input.expiresAt,
  };
  if (input.introduction.message != null) body.message = input.introduction.message;
  return body;
}

export interface FriendOutcomeBodyInput {
  readonly from: PeerKey;
  readonly outcome: "accepted" | "rejected";
  readonly profile: SenderProfile | null;
  readonly requestId: string;
  readonly resolvedAt: number;
  readonly requestDeadline: number | null;
}

/** an accept carries the responder's profile; a reject carries nothing but the identifiers. */
export function friendOutcomeBody(input: FriendOutcomeBodyInput): WireBody {
  const body: WireBody = input.outcome === "accepted"
    ? { type: "friend-accept", v: 1, fromNodeId: input.from, ...profileFields(input.profile) }
    : { type: "friend-reject", v: 1, fromNodeId: input.from };
  body.requestId = input.requestId;
  body.resolvedAt = input.resolvedAt;
  if (input.requestDeadline !== null) body.requestDeadline = input.requestDeadline;
  return body;
}

export interface HeartbeatBodyInput {
  readonly from: PeerKey;
  readonly username: string;
}

/** the presence ping. its node id is informational: a receiver trusts the transport's peer, never this field. */
export function heartbeatBody(input: HeartbeatBodyInput): WireBody {
  return { type: "heartbeat", v: 1, nodeId: input.from, username: input.username };
}

/**
 * inlines what fits of `bundles` (the sender's seal ticket bundles, one per active device) as the
 * body's optional `tickets`, outside the signed statement, within FRIEND_TICKETS_MAX_BYTES and the
 * current suite first. returns the number of tickets left for the direct `haruspex:seal-tickets`
 * exchange. a body with nothing inlined gets no `tickets` field.
 */
export function attachTickets(body: WireBody, bundles: readonly unknown[], currentSuite: string): number {
  const inlined = inlineTickets(bundles, currentSuite, FRIEND_TICKETS_MAX_BYTES);
  if (inlined.length > 0) body.tickets = inlined as JsonValue;
  return ticketCount(bundles) - ticketCount(inlined);
}
