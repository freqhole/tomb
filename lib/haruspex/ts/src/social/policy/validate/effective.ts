// effective policy: applies app bounds to a validated user policy, with a trace of every change.

import type { AcceptRule } from "../../request/accept.js";
import {
  equivalentProfileField,
  ProfileRules,
  type ProfilePolicy,
} from "../../profile/profile.js";
import type {
  EffectiveSocialPolicy, JsonValue, KnownCondition, PolicyResult, PolicyTrace, RelayKindOverride,
  RelayKindRule, RelayScope,
} from "../types.js";
import { cloneBounds, clonePolicy } from "../clone.js";
import { addTrace } from "../trace.js";
import {
  actionRank, appNamespaceRule, boundKindRule, effectiveNamespaceRule, pairKey,
} from "../intersect.js";
import { invalid } from "./fields.js";
import {
  appKindBoundPath, appNamespaceBoundPath, toProfilePolicy, userKindRule, userNamespaceRule,
  validateForEffective,
} from "./effective-rules.js";

/**
 * intersects embedded and supplied app-owned bounds before applying the user
 * policy. missing bounds use deny-oriented defaults; inputs are not mutated.
 */
export function effectivePolicy(user: unknown, bounds?: unknown): PolicyResult<EffectiveSocialPolicy> {
  const validated = validateForEffective(user, bounds);
  if (!validated.ok) return validated;
  const policy = clonePolicy(validated.user);
  const appBounds = cloneBounds(validated.bounds);
  const trace: PolicyTrace = [];

  if (appBounds.allowedKinds.defaultRule === "drop") {
    const unrepresentableAllowedKind = appBounds.allowedKinds.overrides.find((item) => {
      if (item.namespace === null || item.rule !== "pass_through") return false;
      const userNamespace = userNamespaceRule(policy, item.namespace);
      const userKind = userKindRule(policy, item.namespace, item.kind) ?? userNamespace;
      return userNamespace === "pass_through" &&
        userKind === "pass_through" &&
        appNamespaceRule(appBounds, item.namespace) === "pass_through";
    });
    if (unrepresentableAllowedKind) {
      return {
        ok: false,
        error: invalid(
          "app_bounds.allowed_kinds.default_rule",
          "effective RelayPolicy cannot represent exact namespaced allows with a drop kind default",
        ),
      };
    }
  }

  let requestMode = policy.requestMode;
  if (!appBounds.allowedRequestModes.includes(requestMode)) {
    if (!appBounds.allowedRequestModes.includes("nobody")) {
      return {
        ok: false,
        error: invalid("app_bounds.allowed_request_modes", "must permit nobody when excluding a user mode"),
      };
    }
    requestMode = "nobody";
    addTrace(trace, "requestMode", null, "app_bounds.allowed_request_modes", requestMode);
  }

  const acceptRules: AcceptRule[] = [];
  for (let index = 0; index < policy.accept.rules.length; index++) {
    const rule = policy.accept.rules[index];
    const kind = rule.when.type as KnownCondition;
    if (!appBounds.allowedAcceptConditions.includes(kind)) {
      addTrace(trace, `accept.rules[${index}]`, index, "app_bounds.allowed_accept_conditions", null);
      continue;
    }
    const action = actionRank[rule.then] < actionRank[appBounds.acceptMinimumAction]
      ? appBounds.acceptMinimumAction
      : rule.then;
    if (action !== rule.then) {
      addTrace(
        trace,
        `accept.rules[${index}].then`,
        index,
        "app_bounds.accept_minimum_action",
        action,
      );
    }
    acceptRules.push({ when: { ...rule.when }, then: action });
  }

  const acceptedRelayedRequests = appBounds.allowedRelayedRequests;
  const acceptedGossipInvites = appBounds.allowedGossipInvites;
  const relayedRequests = acceptedRelayedRequests.includes(policy.accept.relayedRequests)
    ? policy.accept.relayedRequests
    : "drop";
  if (relayedRequests !== policy.accept.relayedRequests) {
    if (!acceptedRelayedRequests.includes("drop")) {
      return {
        ok: false,
        error: invalid(
          "app_bounds.allowed_relayed_requests",
          "must permit drop when excluding the user choice",
        ),
      };
    }
    addTrace(trace, "accept.relayedRequests", null, "app_bounds.allowed_relayed_requests", relayedRequests);
  }
  const gossipInvites = acceptedGossipInvites.includes(policy.accept.gossipInvites)
    ? policy.accept.gossipInvites
    : "drop";
  if (gossipInvites !== policy.accept.gossipInvites) {
    if (!acceptedGossipInvites.includes("drop")) {
      return {
        ok: false,
        error: invalid(
          "app_bounds.allowed_gossip_invites",
          "must permit drop when excluding the user choice",
        ),
      };
    }
    addTrace(trace, "accept.gossipInvites", null, "app_bounds.allowed_gossip_invites", gossipInvites);
  }
  const sharesFrom = appBounds.allowedShareAudiences.includes(policy.accept.sharesFrom)
    ? policy.accept.sharesFrom
    : "nobody";
  if (sharesFrom !== policy.accept.sharesFrom) {
    if (!appBounds.allowedShareAudiences.includes("nobody")) {
      return {
        ok: false,
        error: invalid(
          "app_bounds.allowed_share_audiences",
          "must permit nobody when excluding the user choice",
        ),
      };
    }
    addTrace(trace, "accept.sharesFrom", null, "app_bounds.allowed_share_audiences", sharesFrom);
  }

  const profileDisclosure = policy.profile.disclosure.map((rule, index) => {
    const fields = rule.fields.filter((field) =>
      appBounds.allowedProfileFields.some((candidate) => equivalentProfileField(field, candidate))
    );
    if (fields.length !== rule.fields.length) {
      addTrace(
        trace,
        `profile.disclosure[${index}].fields`,
        null,
        "app_bounds.allowed_profile_fields",
        fields,
      );
    }
    return { audience: rule.audience, fields };
  });
  const profile: ProfilePolicy = { disclosure: profileDisclosure };
  let scope: RelayScope;
  if (policy.relay.scope === "friends") {
    scope = appBounds.relayScope.friends
      ? "friends"
      : { groups: [] };
  } else {
    const groups = policy.relay.scope.groups.filter((group) =>
      appBounds.relayScope.groups.mode === "any" ||
      appBounds.relayScope.groups.ids.includes(group)
    );
    scope = { groups };
  }
  if (JSON.stringify(scope) !== JSON.stringify(policy.relay.scope)) {
    const scopeJson: JsonValue = scope === "friends" ? "friends" : { groups: [...scope.groups] };
    addTrace(trace, "relay.scope", null, "app_bounds.relay_scope", scopeJson);
  }

  const relayDisclosure = profileDisclosure.find((rule) =>
    rule.audience === "relay" || rule.audience === "everyone"
  )?.fields ?? [];
  const relayCarriesBeforeBounds = policy.relay.carries.filter((field) =>
    relayDisclosure.some((candidate) => equivalentProfileField(field, candidate))
  );
  const carries = relayCarriesBeforeBounds.filter((field) =>
    appBounds.allowedProfileFields.some((candidate) => equivalentProfileField(field, candidate))
  );
  if (carries.length !== relayCarriesBeforeBounds.length) {
    addTrace(
      trace,
      "relay.carries",
      null,
      "app_bounds.allowed_profile_fields",
      carries,
    );
  }

  const namespaceNames = new Set([
    ...Object.keys(policy.relay.namespaces.overrides),
    ...Object.keys(appBounds.allowedNamespaces.overrides),
  ]);
  const namespaceDefaultRule = appBounds.allowedKinds.defaultRule === "drop"
    ? "drop"
    : effectiveNamespaceRule(
    policy.relay.namespaces.defaultRule,
    appBounds.allowedNamespaces.defaultRule,
  );
  if (namespaceDefaultRule !== policy.relay.namespaces.defaultRule) {
    addTrace(
      trace,
      "relay.namespaces.defaultRule",
      null,
      appBounds.allowedKinds.defaultRule === "drop" &&
          policy.relay.namespaces.defaultRule === "pass_through"
        ? "app_bounds.allowed_kinds.default_rule"
        : "app_bounds.allowed_namespaces.default_rule",
      namespaceDefaultRule,
    );
  }
  const namespaceOverrides: Record<string, RelayKindRule> = {};
  for (const namespace of [...namespaceNames].sort()) {
    const userRule = userNamespaceRule(policy, namespace);
    const appRule = appNamespaceRule(appBounds, namespace);
    const rule = appBounds.allowedKinds.defaultRule === "drop"
      ? "drop"
      : effectiveNamespaceRule(userRule, appRule);
    if (rule !== namespaceDefaultRule) {
      Object.defineProperty(namespaceOverrides, namespace, {
        value: rule, enumerable: true, configurable: true, writable: true,
      });
    }
    if (rule !== userRule) {
      const exactAppBound = Object.hasOwn(appBounds.allowedNamespaces.overrides, namespace);
      addTrace(
        trace,
        `relay.namespaces.overrides.${namespace}`,
        null,
        appBounds.allowedKinds.defaultRule === "drop"
          ? "app_bounds.allowed_kinds.default_rule"
          : exactAppBound
            ? "app_bounds.allowed_namespaces.overrides"
            : "app_bounds.allowed_namespaces.default_rule",
        rule,
      );
    }
  }

  const kindKeys = new Map<string, { namespace: string | null; kind: string }>();
  for (const kind of policy.relay.kinds) {
    kindKeys.set(pairKey(kind.namespace, kind.kind), { namespace: kind.namespace, kind: kind.kind });
  }
  for (const kind of appBounds.allowedKinds.overrides) {
    kindKeys.set(pairKey(kind.namespace, kind.kind), { namespace: kind.namespace, kind: kind.kind });
  }
  const effectiveKinds: RelayKindOverride[] = [];
  for (const { namespace, kind } of kindKeys.values()) {
    const userExactRule = userKindRule(policy, namespace, kind);
    const userNamespace = namespace === null ? "pass_through" : userNamespaceRule(policy, namespace);
    const userKind = userExactRule ?? (namespace === null ? "drop" : userNamespace);
    const userRule = userNamespace === "pass_through" && userKind === "pass_through"
      ? "pass_through"
      : "drop";
    const appRule = boundKindRule(appBounds, namespace, kind);
    const namespaceAppRule = namespace === null ? "pass_through" : appNamespaceRule(appBounds, namespace);
    const effectiveRule = userNamespace === "pass_through" &&
        userKind === "pass_through" &&
        appRule === "pass_through" &&
        namespaceAppRule === "pass_through"
      ? "pass_through"
      : "drop";
    const effectiveIndex = effectiveKinds.length;
    effectiveKinds.push({ namespace, kind, rule: effectiveRule });
    if (effectiveRule !== userRule) {
      const appBound = namespace !== null && namespaceAppRule === "drop"
        ? appNamespaceBoundPath(appBounds, namespace)
        : appKindBoundPath(appBounds, namespace, kind);
      addTrace(
        trace,
        `relay.kinds[${effectiveIndex}].rule`,
        null,
        appBound,
        effectiveRule,
      );
    }
  }

  const maxItemBytes = Math.min(policy.relay.maxItemBytes, appBounds.maxItemBytes);
  if (maxItemBytes !== policy.relay.maxItemBytes) {
    addTrace(trace, "relay.maxItemBytes", null, "app_bounds.max_item_bytes", maxItemBytes);
  }
  const maxBatchBytes = Math.min(policy.relay.maxBatchBytes, appBounds.maxBatchBytes);
  if (maxBatchBytes !== policy.relay.maxBatchBytes) {
    addTrace(trace, "relay.maxBatchBytes", null, "app_bounds.max_batch_bytes", maxBatchBytes);
  }
  const ttlDays = Math.min(policy.relay.ttlDays, appBounds.maxTtlDays);
  if (ttlDays !== policy.relay.ttlDays) {
    addTrace(trace, "relay.ttlDays", null, "app_bounds.max_ttl_days", ttlDays);
  }
  const outcomeRetentionDays = Math.min(
    policy.relay.outcomeRetentionDays,
    appBounds.maxOutcomeRetentionDays,
  );
  if (outcomeRetentionDays !== policy.relay.outcomeRetentionDays) {
    addTrace(
      trace,
      "relay.outcomeRetentionDays",
      null,
      "app_bounds.max_outcome_retention_days",
      outcomeRetentionDays,
    );
  }
  const requestsPerPeerPerHour = Math.min(
    policy.limits.requestsPerPeerPerHour,
    appBounds.maxRequestsPerPeerPerHour,
  );
  if (requestsPerPeerPerHour !== policy.limits.requestsPerPeerPerHour) {
    addTrace(
      trace,
      "limits.requestsPerPeerPerHour",
      null,
      "app_bounds.max_requests_per_peer_per_hour",
      requestsPerPeerPerHour,
    );
  }

  let retainDays = policy.tombstones.retainDays;
  if (retainDays !== null &&
      (appBounds.minTombstoneRetainDays === null ||
       retainDays < appBounds.minTombstoneRetainDays)) {
    retainDays = appBounds.minTombstoneRetainDays;
    addTrace(
      trace,
      "tombstones.retainDays",
      null,
      "app_bounds.min_tombstone_retain_days",
      retainDays,
    );
  }

  let acceptFrom = policy.knock.acceptFrom;
  if (!appBounds.allowedKnockAcceptFrom.includes(acceptFrom)) {
    if (!appBounds.allowedKnockAcceptFrom.includes("friends")) {
      return {
        ok: false,
        error: invalid(
          "app_bounds.allowed_knock_accept_from",
          "must permit friends when excluding the user choice",
        ),
      };
    }
    acceptFrom = "friends";
    addTrace(
      trace,
      "knock.acceptFrom",
      null,
      "app_bounds.allowed_knock_accept_from",
      acceptFrom,
    );
  }
  const retryAfterHours = Math.min(
    policy.knock.retryAfterHours,
    appBounds.maxKnockRetryAfterHours,
  );
  if (retryAfterHours !== policy.knock.retryAfterHours) {
    addTrace(
      trace,
      "knock.retryAfterHours",
      null,
      "app_bounds.max_knock_retry_after_hours",
      retryAfterHours,
    );
  }

  const profileRules = {
    ...ProfileRules.fromLimits(policy.profileRules).intersect(ProfileRules.fromLimits(appBounds.profileRules)),
  };
  if (Object.keys(profileRules).some((key) =>
    profileRules[key as keyof typeof profileRules] !== policy.profileRules[key as keyof typeof profileRules]
  )) {
    addTrace(trace, "profileRules", null, "app_bounds.profile_rules", {
      display_name_max_chars: profileRules.displayNameMaxChars,
      bio_max_chars: profileRules.bioMaxChars,
      bio_max_lines: profileRules.bioMaxLines,
      avatar_max_bytes: profileRules.avatarMaxBytes,
    });
  }
  const effective: EffectiveSocialPolicy = {
    requestMode,
    accept: {
      ...policy.accept,
      rules: acceptRules,
      relayedRequests,
      gossipInvites,
      sharesFrom,
    },
    profile: toProfilePolicy(profile),
    profileRules,
    relay: {
      ...policy.relay,
      scope,
      carries,
      ttlDays,
      outcomeRetentionDays,
      kinds: effectiveKinds,
      namespaces: { defaultRule: namespaceDefaultRule, overrides: namespaceOverrides },
      maxItemBytes,
      maxBatchBytes,
    },
    limits: {
      maxPendingPerPeer: 1,
      requestsPerPeerPerHour,
    },
    blocked: { mode: "drop_and_withdraw" },
    tombstones: { retainDays },
    knock: {
      acceptFrom,
      retryAfterHours,
      expireAfterHours: null,
    },
    apps: policy.apps,
    trace,
  };
  return { ok: true, value: effective };
}
