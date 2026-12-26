// lookups and pre-validation used while building the effective policy.

import type { ProfilePolicy } from "../../profile/profile.js";
import type {
  PolicyBounds, PolicyValidationError, RelayKindRule, SocialPolicy,
} from "../types.js";
import { defaultMissingTrustedBounds, normalizeBounds, normalizePolicy } from "../defaults.js";
import { intersectPolicyBounds } from "../intersect.js";
import { validatePolicy } from "./user.js";
import { validateBounds } from "./bounds.js";

function normalizedPolicy(value: unknown): SocialPolicy {
  return normalizePolicy(value) as SocialPolicy;
}

function policyDefaultWhenMissing(value: unknown): SocialPolicy {
  const normalized = normalizedPolicy(value);
  return normalized;
}

export function toProfilePolicy(policy: ProfilePolicy): ProfilePolicy {
  return {
    disclosure: policy.disclosure.map((rule) => ({
      audience: rule.audience,
      fields: [...rule.fields],
    })),
  };
}

export function userNamespaceRule(policy: SocialPolicy, namespace: string): RelayKindRule {
  return Object.hasOwn(policy.relay.namespaces.overrides, namespace)
    ? policy.relay.namespaces.overrides[namespace]
    : policy.relay.namespaces.defaultRule;
}

export function userKindRule(policy: SocialPolicy, namespace: string | null, kind: string):
  RelayKindRule | undefined {
  return policy.relay.kinds.find((item) =>
    item.namespace === namespace && item.kind === kind
  )?.rule;
}

export function appKindBoundPath(bounds: PolicyBounds, namespace: string | null, kind: string): string {
  const index = bounds.allowedKinds.overrides.findIndex((item) =>
    item.namespace === namespace && item.kind === kind
  );
  return index >= 0
    ? `app_bounds.allowed_kinds.overrides[${index}].rule`
    : "app_bounds.allowed_kinds.default_rule";
}

export function appNamespaceBoundPath(bounds: PolicyBounds, namespace: string): string {
  return Object.hasOwn(bounds.allowedNamespaces.overrides, namespace)
    ? `app_bounds.allowed_namespaces.overrides.${namespace}`
    : "app_bounds.allowed_namespaces.default_rule";
}

export function validateForEffective(user: unknown, bounds: unknown):
  | { ok: true; user: SocialPolicy; bounds: PolicyBounds }
  | { ok: false; error: PolicyValidationError } {
  const normalizedUser = policyDefaultWhenMissing(user);
  const policyError = validatePolicy(normalizedUser);
  if (policyError) return { ok: false, error: policyError };
  const normalizedAppBounds = bounds === undefined
    ? defaultMissingTrustedBounds()
    : normalizeBounds(bounds);
  const boundsError = bounds === undefined
    ? undefined
    : validateBounds(normalizedAppBounds, "appBounds");
  if (boundsError) return { ok: false, error: boundsError };
  return {
    ok: true,
    user: normalizedUser,
    bounds: intersectPolicyBounds(
      normalizeBounds(normalizedUser.appBounds) as PolicyBounds,
      normalizedAppBounds as PolicyBounds,
    ),
  };
}
