import { defaultAcceptRules } from "../request/accept.js";
import { defaultProfilePolicy, defaultProfileRuleLimits, type ProfileField } from "../profile/profile.js";
import { isRecord } from "./json.js";
import { knownConditions, type PolicyBounds, type SocialPolicy } from "./types.js";

export const disclosureFields: readonly ProfileField[] = [
  "name", "avatar", "bio", "accent", "apps", "ext:presentation",
];
export const policyTopLevelFields = new Set([
  "id", "rev", "updated_at", "deleted_at", "v", "ext", "extra", "requestMode",
  "accept", "profile", "profileRules", "relay", "limits", "blocked", "tombstones", "knock", "apps", "appBounds",
]);

function defaultsForMissingBounds(): PolicyBounds {
  return {
    allowedRequestModes: [],
    allowedRelayedRequests: [],
    allowedGossipInvites: [],
    allowedShareAudiences: [],
    acceptMinimumAction: "accept",
    allowedAcceptConditions: [],
    allowedProfileFields: [],
    profileRules: defaultProfileRuleLimits(),
    relayScope: { friends: false, groups: { mode: "only", ids: [] } },
    allowedNamespaces: { defaultRule: "drop", overrides: {} },
    allowedKinds: { defaultRule: "drop", overrides: [] },
    maxItemBytes: 1,
    maxBatchBytes: 1,
    maxTtlDays: 1,
    maxOutcomeRetentionDays: 1,
    maxRequestsPerPeerPerHour: 1,
    minTombstoneRetainDays: null,
    allowedKnockAcceptFrom: [],
    maxKnockRetryAfterHours: 1,
  };
}

export function defaultMissingTrustedBounds(): PolicyBounds {
  return {
    ...defaultsForMissingBounds(),
    allowedRequestModes: ["nobody"],
    allowedRelayedRequests: ["drop"],
    allowedGossipInvites: ["drop"],
    allowedShareAudiences: ["nobody"],
    acceptMinimumAction: "ignore",
    allowedKnockAcceptFrom: ["friends"],
    maxItemBytes: 0,
    maxBatchBytes: 0,
    maxTtlDays: 0,
    maxOutcomeRetentionDays: 0,
    maxRequestsPerPeerPerHour: 0,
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
    profileRules: defaultProfileRuleLimits(),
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
    profileRules: defaultProfileRuleLimits(),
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
    apps: { family_apps: [], unlisted: "prompt" },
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
  const profileRules = Object.hasOwn(value, "profileRules") ? value.profileRules : defaults.profileRules;
  const relay = defaultWhenMissing(value.relay, defaults.relay);
  const limits = defaultWhenMissing(value.limits, defaults.limits);
  const blocked = defaultWhenMissing(value.blocked, defaults.blocked);
  const tombstones = defaultWhenMissing(value.tombstones, defaults.tombstones);
  const knock = defaultWhenMissing(value.knock, defaults.knock);
  const apps = Object.hasOwn(value, "apps") ? value.apps : defaults.apps;
  const appBounds = defaultWhenMissing(value.appBounds, defaults.appBounds);

  const fill = (part: unknown, fallback: object) =>
    isRecord(part) ? { ...fallback, ...part } : part;
  const normalizedRelay = fill(relay, defaults.relay);
  if (isRecord(normalizedRelay)) {
    normalizedRelay.namespaces = fill(normalizedRelay.namespaces, defaults.relay.namespaces);
  }
  return {
    ...defaults, ...knownFields, ...unknownFields,
    ext: defaultWhenMissing(value.ext, defaults.ext),
    extra: defaultWhenMissing(value.extra, defaults.extra),
    accept: fill(accept, defaults.accept),
    profile,
    profileRules: fill(profileRules, defaults.profileRules),
    relay: normalizedRelay,
    limits: fill(limits, defaults.limits),
    blocked,
    tombstones: fill(tombstones, defaults.tombstones),
    knock: fill(knock, defaults.knock),
    apps: fill(apps, defaults.apps),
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
    : value.relayScope;
  return {
    ...defaults, ...value, relayScope,
    profileRules: Object.hasOwn(value, "profileRules")
      ? isRecord(value.profileRules) ? { ...defaults.profileRules, ...value.profileRules } : value.profileRules
      : defaults.profileRules,
    allowedNamespaces: fill(value.allowedNamespaces, defaults.allowedNamespaces),
    allowedKinds: fill(value.allowedKinds, defaults.allowedKinds),
  };
}
