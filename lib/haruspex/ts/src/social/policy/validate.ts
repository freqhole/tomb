import {
  MAX_ACCEPT_RULES,
  type AcceptAction,
  type AcceptCondition,
  type AcceptRule,
} from "../request/accept.js";
import type { PolicyResult, SocialPolicy } from "./types.js";
import { isRecord } from "./json.js";
import { createSocialPolicyBodyCodec, createSocialPolicyBodySpec } from "./body.js";
import { normalizeBounds, normalizePolicy } from "./defaults.js";
import { validatePolicy } from "./validate/user.js";
export { defaultPolicyBounds, defaultSocialPolicy } from "./defaults.js";
export { effectivePolicy } from "./validate/effective.js";
export type { SocialPolicyBody } from "./body.js";
export type {
  AbuseLimits, AcceptConditionKind, AcceptSettings, BlockedHandling, EffectiveSocialPolicy,
  GroupIdBounds, JsonValue, KindBounds, KnockSettings, NamespaceBounds, PolicyBounds,
  PolicyResult, PolicyTrace, PolicyTraceEntry, PolicyValidationError, RelayKindOverride,
  RelayKindRule, RelayNamespaceRule, RelayScope, RelayScopeBounds, RelaySettings, RequestMode,
  ShareAudience, SocialPolicy, TombstonePolicy,
} from "./types.js";

/** validates a policy without consulting storage, a clock, or application code. */
export function validateSocialPolicy(policy: unknown): PolicyResult<void> {
  const error = validatePolicy(policy);
  return error ? { ok: false, error } : { ok: true, value: undefined };
}

export const socialPolicyBodySpec = createSocialPolicyBodySpec(
  () => normalizePolicy({}) as SocialPolicy,
  validateSocialPolicy,
);
export const {
  fromWire: socialPolicyBodyFromWire,
  toWire: socialPolicyBodyToWire,
} = createSocialPolicyBodyCodec(socialPolicyBodySpec, (value) => {
  const normalized = normalizePolicy(value);
  return isRecord(normalized)
    ? { ...normalized, appBounds: normalizeBounds(normalized.appBounds) }
    : normalized;
});

export { MAX_ACCEPT_RULES };
export type { AcceptAction, AcceptCondition, AcceptRule };
