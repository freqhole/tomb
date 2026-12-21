// signed friend statements: the canonical bytes a sender signs for a request or an outcome, and
// the origin verifier that checks them. the immediate sender is never signed, so a relayed copy
// verifies exactly like a direct one.

import { sha256 } from "@noble/hashes/sha256.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import type { PeerKey } from "../../identity/foundation/index.js";
import type { Signature } from "../../identity/signing.js";
import { isSignature, verifySignature } from "../../identity/verify-signature.js";
import { canonicalJson } from "../../record/canonical.js";
import type { friendRequestOutcomeEventToWire, incomingFriendRequestToWire } from "../core/decision.js";

export const FRIEND_REQUEST_DOMAIN = "haruspex/friend-request/v1";
export const FRIEND_OUTCOME_DOMAIN = "haruspex/friend-outcome/v1";

export type SocialOriginBinding =
  | {
      readonly kind: "incoming_friend_request";
      readonly immediateSender: PeerKey;
      readonly target: PeerKey;
      readonly event: ReturnType<typeof incomingFriendRequestToWire>;
    }
  | {
      readonly kind: "friend_request_outcome";
      readonly immediateSender: PeerKey;
      readonly target: PeerKey;
      readonly event: ReturnType<typeof friendRequestOutcomeEventToWire>;
    };

export interface VerifiedSocialOrigin {
  readonly binding: SocialOriginBinding;
  readonly evidenceId: string;
}

/** a trusted app verifier validates origin evidence against the complete request binding. */
export interface SocialOriginVerifier {
  verify(
    proof: unknown,
    binding: SocialOriginBinding,
  ): Promise<VerifiedSocialOrigin | null> | VerifiedSocialOrigin | null;
}

/** RFC 8785 bytes of the statement the event's origin signs for the binding's target. */
export function statementBytes(binding: SocialOriginBinding): Uint8Array {
  return canonicalJson(statement(binding));
}

/** the statement the event's origin signs for the binding's target, as a json object. */
export function statement({ kind, target, event }: SocialOriginBinding): Readonly<Record<string, unknown>> {
  if (kind === "incoming_friend_request") {
    const { name, bio, accent, message } = event.introduction;
    return {
      domain: FRIEND_REQUEST_DOMAIN,
      from: event.from,
      to: target,
      request_id: event.request_id,
      sent_at: event.sent_at,
      expires_at: event.expires_at,
      introduction: { name, bio, accent, message },
    };
  }
  const profile = event.profile ?? null;
  return {
    domain: FRIEND_OUTCOME_DOMAIN,
    from: event.from,
    to: target,
    request_id: event.request_id,
    outcome: event.outcome,
    resolved_at: event.resolved_at,
    request_deadline: event.request_deadline,
    profile: profile === null ? null : { name: profile.name, bio: profile.bio, accent: profile.accent },
  };
}

/** an opaque id for the evidence: sha256 over the canonical json of the signature. */
export function evidenceId({ suite, value }: Signature): string {
  return `sha256:${bytesToHex(sha256(canonicalJson({ suite, value })))}`;
}

/** checks a proof that is a signature by the key named in `from`; an outcome must come from its resolver. */
export const signedOriginVerifier: SocialOriginVerifier = {
  async verify(proof, binding) {
    if (!isSignature(proof)) return null;
    if (binding.kind === "friend_request_outcome" && binding.event.from !== binding.event.resolved_by) {
      return null;
    }
    try {
      return await verifySignature(binding.event.from, statementBytes(binding), proof)
        ? { binding, evidenceId: evidenceId(proof) }
        : null;
    } catch {
      return null;
    }
  },
};
