import type { AcceptAction } from "../request/accept.js";
import { equivalentProfileField, ProfileRules } from "../profile/profile.js";
import type { GroupIdBounds, PolicyBounds, RelayKindOverride, RelayKindRule } from "./types.js";

export const actionRank: Readonly<Record<AcceptAction, number>> = {
  accept: 0,
  pending: 1,
  reject: 2,
  ignore: 3,
};

export function pairKey(namespace: string | null, kind: string): string {
  return JSON.stringify([namespace, kind]);
}

export function effectiveNamespaceRule(
  userRule: RelayKindRule,
  appRule: RelayKindRule,
): RelayKindRule {
  return userRule === "pass_through" && appRule === "pass_through"
    ? "pass_through"
    : "drop";
}

export function appNamespaceRule(bounds: PolicyBounds, namespace: string): RelayKindRule {
  return Object.hasOwn(bounds.allowedNamespaces.overrides, namespace)
    ? bounds.allowedNamespaces.overrides[namespace]
    : bounds.allowedNamespaces.defaultRule;
}

export function boundKindRule(bounds: PolicyBounds, namespace: string | null, kind: string): RelayKindRule {
  const exact = bounds.allowedKinds.overrides.find((item) =>
    item.namespace === namespace && item.kind === kind
  );
  return exact?.rule ?? bounds.allowedKinds.defaultRule;
}

export function intersectPolicyBounds(left: PolicyBounds, right: PolicyBounds): PolicyBounds {
  const intersection = <T>(a: readonly T[], b: readonly T[]): T[] =>
    a.filter((value) => b.includes(value));
  const leftGroups = left.relayScope.groups;
  const rightGroups = right.relayScope.groups;
  const groups: GroupIdBounds = leftGroups.mode === "any"
    ? rightGroups
    : rightGroups.mode === "any"
      ? leftGroups
      : { mode: "only", ids: intersection(leftGroups.ids, rightGroups.ids) };
  const namespaceNames = new Set([
    ...Object.keys(left.allowedNamespaces.overrides),
    ...Object.keys(right.allowedNamespaces.overrides),
  ]);
  const namespaces: Record<string, RelayKindRule> = {};
  for (const namespace of namespaceNames) {
    Object.defineProperty(namespaces, namespace, {
      value: effectiveNamespaceRule(
        appNamespaceRule(left, namespace),
        appNamespaceRule(right, namespace),
      ),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  const kindPairs = new Map<string, RelayKindOverride>();
  for (const item of [...left.allowedKinds.overrides, ...right.allowedKinds.overrides]) {
    kindPairs.set(pairKey(item.namespace, item.kind), {
      namespace: item.namespace,
      kind: item.kind,
      rule: effectiveNamespaceRule(
        boundKindRule(left, item.namespace, item.kind),
        boundKindRule(right, item.namespace, item.kind),
      ),
    });
  }
  return {
    allowedRequestModes: intersection(left.allowedRequestModes, right.allowedRequestModes),
    allowedRelayedRequests: intersection(left.allowedRelayedRequests, right.allowedRelayedRequests),
    allowedGossipInvites: intersection(left.allowedGossipInvites, right.allowedGossipInvites),
    allowedShareAudiences: intersection(left.allowedShareAudiences, right.allowedShareAudiences),
    acceptMinimumAction: actionRank[left.acceptMinimumAction] >= actionRank[right.acceptMinimumAction]
      ? left.acceptMinimumAction
      : right.acceptMinimumAction,
    allowedAcceptConditions: intersection(left.allowedAcceptConditions, right.allowedAcceptConditions),
    allowedProfileFields: left.allowedProfileFields.filter((field) =>
      right.allowedProfileFields.some((candidate) => equivalentProfileField(field, candidate))
    ),
    profileRules: {
      ...ProfileRules.fromLimits(left.profileRules).intersect(ProfileRules.fromLimits(right.profileRules)),
    },
    relayScope: { friends: left.relayScope.friends && right.relayScope.friends, groups },
    allowedNamespaces: {
      defaultRule: effectiveNamespaceRule(
        left.allowedNamespaces.defaultRule,
        right.allowedNamespaces.defaultRule,
      ),
      overrides: namespaces,
    },
    allowedKinds: {
      defaultRule: effectiveNamespaceRule(
        left.allowedKinds.defaultRule,
        right.allowedKinds.defaultRule,
      ),
      overrides: [...kindPairs.values()],
    },
    maxItemBytes: Math.min(left.maxItemBytes, right.maxItemBytes),
    maxBatchBytes: Math.min(left.maxBatchBytes, right.maxBatchBytes),
    maxTtlDays: Math.min(left.maxTtlDays, right.maxTtlDays),
    maxOutcomeRetentionDays: Math.min(left.maxOutcomeRetentionDays, right.maxOutcomeRetentionDays),
    maxRequestsPerPeerPerHour: Math.min(
      left.maxRequestsPerPeerPerHour,
      right.maxRequestsPerPeerPerHour,
    ),
    minTombstoneRetainDays: left.minTombstoneRetainDays === null ||
        right.minTombstoneRetainDays === null
      ? null
      : Math.max(left.minTombstoneRetainDays, right.minTombstoneRetainDays),
    allowedKnockAcceptFrom: intersection(left.allowedKnockAcceptFrom, right.allowedKnockAcceptFrom),
    maxKnockRetryAfterHours: Math.min(left.maxKnockRetryAfterHours, right.maxKnockRetryAfterHours),
  };
}
