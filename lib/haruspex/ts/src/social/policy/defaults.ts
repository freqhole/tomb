import { defaultAcceptRules } from "../accept.js";
import { defaultProfilePolicy, type ProfileField } from "../profile.js";
import { isRecord } from "./json.js";
import { knownConditions, type PolicyBounds, type SocialPolicy } from "./types.js";

export const disclosureFields: readonly ProfileField[] = [
  "name", "avatar", "bio", "accent", "apps", "ext:presentation",
];
export const policyTopLevelFields = new Set([
  "id", "rev", "updated_at", "deleted_at", "v", "ext", "extra", "requestMode",
  "accept", "profile", "relay", "limits", "blocked", "tombstones", "knock", "appBounds",
]);

function defaultsForMissingBounds(): PolicyBounds {
  return {
    allowedRequestModes: ["nobody"],
    allowedRelayedRequests: ["drop"],
    allowedGossipInvites: ["drop"],
    allowedShareAudiences: ["nobody"],
    acceptMinimumAction: "ignore",
    allowedAcceptConditions: [],
    allowedProfileFields: [],
    relayScope: { friends: false, groups: { mode: "only", ids: [] } },
    allowedNamespaces: { defaultRule: "drop", overrides: {} },
    allowedKinds: { defaultRule: "drop", overrides: [] },
    maxItemBytes: 0,
    maxBatchBytes: 0,
    maxTtlDays: 0,
    maxOutcomeRetentionDays: 0,
    maxRequestsPerPeerPerHour: 0,
    minTombstoneRetainDays: null,
    allowedKnockAcceptFrom: ["friends"],
    maxKnockRetryAfterHours: 0,
  };
}

/** returns the deterministic v1 application bounds used by the shared default policy. */
export function defaultPolicyBounds(): PolicyBounds {
  return {
    allowedRequestModes: ["everyone", "nobody"],
    allowedRelayedRequests: ["same_as_direct", "drop"],
    allowedGossipInvites: ["same_as_direct", "drop"],
    allowedShareAudiences: ["friends", "groups", "nobody"],
    acceptMinimumAction: "accept",
    allowedAcceptConditions: [...knownConditions],
    allowedProfileFields: [...disclosureFields],
    relayScope: { friends: true, groups: { mode: "any" } },
    allowedNamespaces: { defaultRule: "drop", overrides: {} },
    allowedKinds: {
      defaultRule: "drop",
      overrides: [
        { namespace: null, kind: "friend-request", rule: "pass_through" },
        { namespace: null, kind: "friend-outcome", rule: "pass_through" },
      ],
    },
    maxItemBytes: 65_536,
    maxBatchBytes: 262_144,
    maxTtlDays: 60,
    maxOutcomeRetentionDays: 60,
    maxRequestsPerPeerPerHour: 5,
    minTombstoneRetainDays: null,
    allowedKnockAcceptFrom: ["friends"],
    maxKnockRetryAfterHours: 720,
  };
}

/** returns the deterministic, closed-vocabulary v1 policy. */
export function defaultSocialPolicy(): SocialPolicy {
  return {
    id: "social-policy",
    rev: 1,
    updated_at: 0,
    deleted_at: null,
    v: 1,
    ext: {},
    extra: {},
    requestMode: "everyone",
    accept: {
      rules: defaultAcceptRules(),
      digestsFrom: "friends",
      relayedRequests: "same_as_direct",
      gossipInvites: "same_as_direct",
      sharesFrom: "friends",
    },
    profile: defaultProfilePolicy(),
    relay: {
      scope: "friends",
      carries: [...disclosureFields],
      ttlDays: 60,
      outcomeRetentionDays: 60,
      kinds: [
        { namespace: null, kind: "friend-request", rule: "pass_through" },
        { namespace: null, kind: "friend-outcome", rule: "pass_through" },
      ],
      namespaces: { defaultRule: "pass_through", overrides: {} },
      maxItemBytes: 65_536,
      maxBatchBytes: 262_144,
    },
    limits: { maxPendingPerPeer: 1, requestsPerPeerPerHour: 5 },
    blocked: { mode: "drop_and_withdraw" },
    tombstones: { retainDays: null },
    knock: { acceptFrom: "anyone", retryAfterHours: 24, expireAfterHours: null },
    appBounds: defaultPolicyBounds(),
  };
}

function defaultWhenMissing<T>(value: unknown, fallback: T): unknown {
  return value === undefined ? fallback : value;
}

export function normalizePolicy(value: unknown): unknown {
  if (!isRecord(value)) return value;
  const defaults = defaultSocialPolicy();
  const knownFields: Record<string, unknown> = {};
  const unknownFields: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(
      policyTopLevelFields.has(key) ? knownFields : unknownFields,
      key,
      { value: item, enumerable: true, configurable: true, writable: true },
    );
  }
  const accept = defaultWhenMissing(value.accept, defaults.accept);
  const profile = defaultWhenMissing(value.profile, defaults.profile);
  const relay = defaultWhenMissing(value.relay, defaults.relay);
  const limits = defaultWhenMissing(value.limits, defaults.limits);
  const blocked = defaultWhenMissing(value.blocked, defaults.blocked);
  const tombstones = defaultWhenMissing(value.tombstones, defaults.tombstones);
  const knock = defaultWhenMissing(value.knock, defaults.knock);
  const appBounds = defaultWhenMissing(value.appBounds, defaults.appBounds);

  const fill = (part: unknown, fallback: object) =>
    isRecord(part) ? { ...fallback, ...part } : part;
  return {
    ...defaults, ...knownFields, ...unknownFields,
    ext: defaultWhenMissing(value.ext, defaults.ext),
    extra: defaultWhenMissing(value.extra, defaults.extra),
    accept: fill(accept, defaults.accept),
    profile: fill(profile, defaults.profile),
    relay: fill(relay, defaults.relay),
    limits: fill(limits, defaults.limits),
    blocked: fill(blocked, defaults.blocked),
    tombstones: fill(tombstones, defaults.tombstones),
    knock: fill(knock, defaults.knock),
    appBounds,
  };
}

export function normalizeBounds(value: unknown): unknown {
  const defaults = defaultsForMissingBounds();
  if (!isRecord(value)) return value === undefined ? defaults : value;
  const fill = (part: unknown, fallback: object) =>
    part === undefined ? fallback : isRecord(part) ? { ...fallback, ...part } : part;
  const relayScope = value.relayScope === undefined
    ? defaults.relayScope
    : isRecord(value.relayScope)
      ? {
        ...defaults.relayScope,
        ...value.relayScope,
        groups: value.relayScope.groups === undefined
          ? defaults.relayScope.groups
          : value.relayScope.groups,
      }
      : value.relayScope;
  return {
    ...defaults, ...value, relayScope,
    allowedNamespaces: fill(value.allowedNamespaces, defaults.allowedNamespaces),
    allowedKinds: fill(value.allowedKinds, defaults.allowedKinds),
  };
}
