// the link ceremony as two pure state machines, one per side: step(state, event, now) returns the next
// state and the effects a driver performs. no io, no clock, no randomness: the driver feeds the results
// of dialing, signing, checking and the users' answers back in as events.

import type { PeerKey } from "../../identity/index.js";
import type { Signature } from "../../identity/signing.js";
import type { UnixMillis } from "../../social/core/primitives.js";
import type { DeviceOp, IdentityRef } from "../ops.js";
import { linkCode } from "./code.js";
import type { LinkAdd, LinkBundle, LinkFailure, LinkMessage } from "./messages.js";
import type { LinkOffer } from "./offer.js";

/** once the transfer starts this replaces the offer's expiry as the deadline. */
export const TRANSFER_TIMEOUT_MS = 30_000;

export type NewDevicePhase =
  | "showing_offer" | "awaiting_request" | "comparing_code" | "awaiting_add" | "accepting" | "receiving" | "done"
  | "failed";
export type ExistingDevicePhase =
  | "scanning" | "dialing" | "comparing_code" | "approving" | "sending" | "done" | "failed";

interface LinkState<P extends string> {
  readonly phase: P;
  readonly offer: LinkOffer;
  /** the authenticated counterparty once a stream agreed on the feature. */
  readonly peer?: PeerKey;
  readonly identity?: IdentityRef;
  readonly existingKey?: PeerKey;
  /** each user's answer to "do the words match". */
  readonly local?: boolean;
  readonly remote?: boolean;
  readonly deadline?: UnixMillis;
  /** what the side waits for inside a phase that spans a driver round trip. */
  readonly stage?: "accepted" | "verify" | "result" | "install";
  readonly reason?: LinkFailure;
}

export type NewDeviceState = LinkState<NewDevicePhase>;
export type ExistingDeviceState = LinkState<ExistingDevicePhase>;

export type LinkEffect =
  | { readonly kind: "send"; readonly message: LinkMessage }
  | { readonly kind: "show_code"; readonly words: readonly string[] }
  /** another stream for a taken or used offer: answer link-result with the reason and close it. */
  | { readonly kind: "refuse"; readonly to: PeerKey; readonly reason: LinkFailure }
  /** a stream that did not agree on the feature: close it without any link message. */
  | { readonly kind: "turn_away"; readonly to: PeerKey }
  /** the existing device's start checks: active itself, the key unknown, the bundle within bounds. */
  | { readonly kind: "check" }
  | { readonly kind: "dial" }
  | { readonly kind: "ask_gate" }
  | { readonly kind: "send_add" }
  | { readonly kind: "verify_acceptance"; readonly accepted: Signature }
  | { readonly kind: "send_done" }
  | { readonly kind: "commit" }
  | { readonly kind: "sign_acceptance"; readonly statement: LinkAdd["statement"] }
  | { readonly kind: "install"; readonly ops: readonly DeviceOp[]; readonly bundle: LinkBundle }
  | { readonly kind: "close" };

export type LinkEvent =
  | { readonly kind: "start" }
  | { readonly kind: "hello"; readonly from: PeerKey; readonly agreed: boolean }
  | { readonly kind: "connected"; readonly agreed: boolean }
  | { readonly kind: "unreachable" }
  | { readonly kind: "message"; readonly from: PeerKey; readonly message: LinkMessage }
  | { readonly kind: "confirm"; readonly ok: boolean }
  | { readonly kind: "gate"; readonly allowed: boolean }
  | { readonly kind: "signed"; readonly accepted: Signature }
  | { readonly kind: "checked"; readonly ok: boolean; readonly reason?: LinkFailure }
  | { readonly kind: "abort"; readonly reason: LinkFailure }
  | { readonly kind: "tick" };

export interface LinkStep<S> {
  readonly state: S;
  readonly effects: readonly LinkEffect[];
}

type AnyState = NewDeviceState | ExistingDeviceState;

export function newDeviceState(offer: LinkOffer): NewDeviceState {
  return { phase: "showing_offer", offer };
}

export function existingDeviceState(offer: LinkOffer, identity: IdentityRef, existingKey: PeerKey): ExistingDeviceState {
  return { phase: "scanning", offer, identity, existingKey };
}

const stay = <S>(state: S): LinkStep<S> => ({ state, effects: [] });

function send(state: AnyState, message: { readonly type: LinkMessage["type"] } & Record<string, unknown>): LinkEffect {
  return { kind: "send", message: { v: 1, nonce: state.offer.nonce, ...message } as LinkMessage };
}

/** notify: tell the peer with link-result; false when the failure came from the peer or no link message may go. */
function fail<S extends AnyState>(state: S, reason: LinkFailure, notify: boolean, first: readonly LinkEffect[] = []): LinkStep<S> {
  const effects = [...first];
  if (state.peer !== undefined) {
    if (notify) effects.push(send(state, { type: "haruspex:link-result", ok: false, reason }));
    effects.push({ kind: "close" });
  }
  const { stage: _stage, ...rest } = state;
  return { state: { ...rest, phase: "failed", reason } as S, effects };
}

function moveOn<S extends AnyState>(state: S, phase: S["phase"], effects: readonly LinkEffect[], extra: Partial<S> = {}): LinkStep<S> {
  const { stage: _stage, ...rest } = state;
  return { state: { ...rest, ...extra, phase } as S, effects };
}

/**
 * what both sides do alike: terminal states, aborts, expiry, the code comparison and the peer's messages
 * that end the attempt. undefined hands the event to the side's own table.
 */
function shared<S extends AnyState>(
  state: S, event: LinkEvent, now: UnixMillis, compared: (state: S, effects: LinkEffect[]) => LinkStep<S>,
): LinkStep<S> | undefined {
  if (state.phase === "done" || state.phase === "failed") return stay(state);
  if (event.kind === "abort") return fail(state, event.reason, true);
  if (now >= (state.deadline ?? state.offer.expiresAt)) {
    return fail(state, state.deadline === undefined ? "expired" : "timeout", true);
  }
  if (event.kind === "confirm") {
    return state.phase === "comparing_code" ? answer(state, "local", event.ok, compared) : stay(state);
  }
  if (event.kind !== "message") return undefined;
  const { from, message } = event;
  if (state.peer === undefined || from !== state.peer) return stay(state);
  if (message.nonce !== state.offer.nonce) return fail(state, "bad_offer", true);
  if (message.type === "haruspex:link-result" && !message.ok) return fail(state, message.reason ?? "refused", false);
  if (message.type === "haruspex:link-confirm") {
    return state.phase === "comparing_code" ? answer(state, "remote", message.ok, compared) : fail(state, "bad_offer", true);
  }
  return undefined;
}

function answer<S extends AnyState>(
  state: S, who: "local" | "remote", ok: boolean, compared: (state: S, effects: LinkEffect[]) => LinkStep<S>,
): LinkStep<S> {
  if (who === "local" && state.local !== undefined) return stay(state);
  const effects = who === "local" ? [send(state, { type: "haruspex:link-confirm", ok })] : [];
  if (!ok) return fail(state, "wrong_code", false, effects);
  const next = { ...state, [who]: true };
  return next.local && next.remote ? compared(next, effects) : { state: next, effects };
}

const codeFor = ({ offer, existingKey }: AnyState): LinkEffect =>
  ({ kind: "show_code", words: linkCode(offer.nonce, existingKey!, offer.key) });

const unexpected = <S extends AnyState>(state: S, event: LinkEvent): LinkStep<S> =>
  event.kind === "message" ? fail(state, "bad_offer", true) : stay(state);

export function stepNewDevice(state: NewDeviceState, event: LinkEvent, now: UnixMillis): LinkStep<NewDeviceState> {
  if (event.kind === "hello") {
    if (!event.agreed) return { state, effects: [{ kind: "turn_away", to: event.from }] };
    if (state.phase !== "showing_offer") {
      return { state, effects: [{ kind: "refuse", to: event.from, reason: state.reason === "expired" ? "expired" : "refused" }] };
    }
    if (now >= state.offer.expiresAt) return fail(state, "expired", false, [{ kind: "refuse", to: event.from, reason: "expired" }]);
    return moveOn(state, "awaiting_request", [], { peer: event.from });
  }
  const common = shared(state, event, now, (next, effects) => moveOn(next, "awaiting_add", effects));
  if (common) return common;
  const message = event.kind === "message" ? event.message : undefined;
  switch (state.phase) {
    case "awaiting_request":
      if (message?.type !== "haruspex:link-request") break;
      if (message.existingKey !== state.peer) return fail(state, "bad_offer", true);
      return moveOn(state, "comparing_code", [codeFor({ ...state, existingKey: message.existingKey })], {
        identity: message.identity, existingKey: message.existingKey,
      });
    case "awaiting_add": {
      if (message?.type !== "haruspex:link-add") break;
      const { statement } = message;
      if (statement.key !== state.offer.key || statement.by !== state.existingKey || statement.identity !== state.identity) {
        return fail(state, "bad_offer", true);
      }
      return moveOn(state, "accepting", [{ kind: "sign_acceptance", statement }]);
    }
    case "accepting":
      if (event.kind !== "signed") break;
      return moveOn(state, "receiving", [send(state, { type: "haruspex:link-accepted", accepted: event.accepted })], {
        deadline: (now + TRANSFER_TIMEOUT_MS) as UnixMillis,
      });
    case "receiving":
      if (message?.type === "haruspex:link-done" && state.stage === undefined) {
        return { state: { ...state, stage: "install" }, effects: [{ kind: "install", ops: message.ops, bundle: message.bundle }] };
      }
      if (event.kind !== "checked" || state.stage !== "install") break;
      return event.ok
        ? moveOn(state, "done", [send(state, { type: "haruspex:link-result", ok: true }), { kind: "close" }])
        : fail(state, event.reason ?? "refused", true);
  }
  return unexpected(state, event);
}

export function stepExistingDevice(state: ExistingDeviceState, event: LinkEvent, now: UnixMillis): LinkStep<ExistingDeviceState> {
  const common = shared(state, event, now, (next, effects) => moveOn(next, "approving", [...effects, { kind: "ask_gate" }]));
  if (common) return common;
  const message = event.kind === "message" ? event.message : undefined;
  switch (state.phase) {
    case "scanning":
      if (event.kind === "start") return { state, effects: [{ kind: "check" }] };
      if (event.kind !== "checked") break;
      return event.ok ? moveOn(state, "dialing", [{ kind: "dial" }]) : fail(state, event.reason ?? "refused", false);
    case "dialing":
      if (event.kind === "unreachable") return fail(state, "unreachable", false);
      if (event.kind !== "connected") break;
      if (!event.agreed) return fail({ ...state, peer: state.offer.key }, "unsupported", false);
      return moveOn(state, "comparing_code", [
        send(state, { type: "haruspex:link-request", identity: state.identity, existingKey: state.existingKey }),
        codeFor(state),
      ], { peer: state.offer.key });
    case "approving":
      if (event.kind !== "gate") break;
      return event.allowed
        ? moveOn(state, "sending", [{ kind: "send_add" }], { stage: "accepted", deadline: (now + TRANSFER_TIMEOUT_MS) as UnixMillis })
        : fail(state, "unauthorized", true);
    case "sending":
      if (message?.type === "haruspex:link-accepted" && state.stage === "accepted") {
        return { state: { ...state, stage: "verify" }, effects: [{ kind: "verify_acceptance", accepted: message.accepted }] };
      }
      if (event.kind === "checked" && state.stage === "verify") {
        return event.ok
          ? { state: { ...state, stage: "result" }, effects: [{ kind: "send_done" }] }
          : fail(state, event.reason ?? "bad_offer", true);
      }
      if (message?.type === "haruspex:link-result" && state.stage === "result") {
        return moveOn(state, "done", [{ kind: "commit" }, { kind: "close" }]);
      }
  }
  return unexpected(state, event);
}
