import { cloneUnknownBag } from "./json.js";
import type { PolicyBounds, SocialPolicy } from "./types.js";

export function clonePolicy(policy: SocialPolicy): SocialPolicy {
  return {
    ...policy,
    ext: cloneUnknownBag(policy.ext),
    extra: cloneUnknownBag(policy.extra),
    accept: {
      ...policy.accept,
      rules: policy.accept.rules.map((rule) => ({
        when: { ...rule.when },
        then: rule.then,
      })),
    },
    profile: {
      disclosure: policy.profile.disclosure.map((rule) => ({
        audience: rule.audience,
        fields: [...rule.fields],
      })),
    },
    profileRules: { ...policy.profileRules },
    relay: {
      ...policy.relay,
      scope: policy.relay.scope === "friends"
        ? "friends"
        : { groups: [...policy.relay.scope.groups] },
      carries: [...policy.relay.carries],
      kinds: policy.relay.kinds.map((item) => ({ ...item })),
      namespaces: {
        defaultRule: policy.relay.namespaces.defaultRule,
        overrides: { ...policy.relay.namespaces.overrides },
      },
    },
    limits: { ...policy.limits },
    blocked: { ...policy.blocked },
    tombstones: { ...policy.tombstones },
    knock: { ...policy.knock },
    apps: { ...policy.apps, family_apps: [...policy.apps.family_apps] },
    appBounds: policy.appBounds,
  };
}

export function cloneBounds(bounds: PolicyBounds): PolicyBounds {
  return {
    ...bounds,
    allowedRequestModes: [...bounds.allowedRequestModes],
    allowedRelayedRequests: [...bounds.allowedRelayedRequests],
    allowedGossipInvites: [...bounds.allowedGossipInvites],
    allowedShareAudiences: [...bounds.allowedShareAudiences],
    allowedAcceptConditions: [...bounds.allowedAcceptConditions],
    allowedProfileFields: [...bounds.allowedProfileFields],
    profileRules: { ...bounds.profileRules },
    relayScope: {
      friends: bounds.relayScope.friends,
      groups: bounds.relayScope.groups.mode === "any"
        ? { mode: "any" }
        : { mode: "only", ids: [...bounds.relayScope.groups.ids] },
    },
    allowedNamespaces: {
      defaultRule: bounds.allowedNamespaces.defaultRule,
      overrides: { ...bounds.allowedNamespaces.overrides },
    },
    allowedKinds: {
      defaultRule: bounds.allowedKinds.defaultRule,
      overrides: bounds.allowedKinds.overrides.map((item) => ({ ...item })),
    },
    allowedKnockAcceptFrom: [...bounds.allowedKnockAcceptFrom],
  };
}
