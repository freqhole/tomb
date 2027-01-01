// signed friend statements: the canonical bytes a sender signs for a request or an outcome, and
// the origin verifier that checks them. the immediate sender is never signed, so a relayed copy
// verifies exactly like a direct one.

import { sha256 } from "@noble/hashes/sha256.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import { replayAuthority } from "../../devices/authority.js";
import type { DeviceOp, DeviceOptions } from "../../devices/ops.js";
import { DeviceHistoryTooLong, DeviceRulesTooNew } from "../../devices/replay/index.js";
import { DeviceOpsOverQuota } from "../../devices/store.js";
import { FriendAuthorityWireSchema, FriendSignatureWireSchema } from "../../devices/schema.js";
import type { PeerKey } from "../../identity/foundation/index.js";
import type { Signature } from "../../identity/signing.js";
import { verifySignature } from "../../identity/verify-signature.js";
import { canonicalJson } from "../../record/canonical.js";
import type { friendRequestOutcomeEventToWire, incomingFriendRequestToWire } from "../core/decision.js";

export const FRIEND_REQUEST_DOMAIN = "haruspex/friend-request/v1";
export const FRIEND_OUTCOME_DOMAIN = "haruspex/friend-outcome/v1";
export const FRIEND_REMOVE_DOMAIN = "haruspex/friend-remove/v1";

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

/** RFC 8785 bytes of the statement `from` signs when it ends the friendship with `to`. */
export function removalStatementBytes(from: PeerKey, to: PeerKey, removedAt: number): Uint8Array {
  return canonicalJson({ domain: FRIEND_REMOVE_DOMAIN, from, to, removed_at: removedAt });
}

/** a removal is taken only from the device that signed it, on its own stream. */
export async function verifyRemoval(
  proof: unknown, from: PeerKey, to: PeerKey, removedAt: number, device: PeerKey,
  verify = verifySignature,
): Promise<boolean> {
  const parsed = FriendSignatureWireSchema.safeParse(proof);
  if (!parsed.success || (parsed.data.by ?? from) !== device) return false;
  try {
    return await verify(device, removalStatementBytes(from, to, removedAt), parsed.data);
  } catch {
    return false;
  }
}

/** an opaque id for the evidence: sha256 over the canonical json of the signature. */
export function evidenceId({ suite, value }: Signature): string {
  return `sha256:${bytesToHex(sha256(canonicalJson({ suite, value })))}`;
}

export async function verifyFriendOrigin(
  proof: unknown,
  binding: SocialOriginBinding,
  options: Pick<DeviceOptions, "verify" | "derive" | "limits"> & {
    readonly device?: PeerKey;
    readonly stored?: readonly DeviceOp[];
    readonly authority?: unknown;
  } = {},
): Promise<(VerifiedSocialOrigin & { readonly proved: readonly DeviceOp[] }) | null> {
  try {
    const parsed = FriendSignatureWireSchema.safeParse(proof);
    if (!parsed.success) return null;
    if (binding.kind === "friend_request_outcome" && binding.event.from !== binding.event.resolved_by) {
      return null;
    }
    const { from } = binding.event;
    const signer = parsed.data.by ?? from;
    if (options.device !== undefined && signer !== options.device) return null;
    const { stored = [], verify = verifySignature } = options;
    if (!await verify(signer, statementBytes(binding), parsed.data)) return null;
    const authority = FriendAuthorityWireSchema.optional().safeParse(options.authority);
    if (!authority.success) return null;
    const carried = authority.data ?? [];
    if (!stored.length && !carried.length) {
      return signer === from ? { binding, evidenceId: evidenceId(parsed.data), proved: [] } : null;
    }
    const replayed = await replayAuthority(from, stored, carried, options);
    if (!replayed || replayed.set.retired ||
        !replayed.set.devices.some(({ key, status }) => key === signer && status === "active")) return null;
    if (carried.length && stored.some(({ statement }) => statement.kind === "remove_key" && statement.key === signer)) {
      const known = await replayAuthority(from, stored, [], options);
      if (known?.set.devices.some(({ key, status }) => key === signer && status === "removed")) return null;
    }
    return { binding, evidenceId: evidenceId(parsed.data), proved: replayed.proved };
  } catch (error) {
    if (error instanceof DeviceRulesTooNew || error instanceof DeviceHistoryTooLong || error instanceof DeviceOpsOverQuota) throw error;
    return null;
  }
}

/** the default verifier has no held device history. */
export const signedOriginVerifier: SocialOriginVerifier = {
  async verify(proof, binding) {
    const verified = await verifyFriendOrigin(proof, binding);
    return verified && { binding, evidenceId: verified.evidenceId };
  },
};
