import {
  MAX_ACCEPT_RULES,
  type AcceptAction,
  type AcceptCondition,
  type AcceptRule,
} from "./accept.js";
import {
  ProfileAudienceSchema,
  ProfileFieldSchema,
  equivalentProfileField,
  ProfileRules,
  type ProfilePolicy,
} from "./profile.js";
import {
  EXTRA_MAX_BYTES,
  EXTRA_MAX_DEPTH,
  measureJson,
} from "../record/extra.js";
import type {
  EffectiveSocialPolicy, JsonValue, KnownCondition, PolicyBounds,
  PolicyResult, PolicyTrace, PolicyValidationError, RelayKindOverride, RelayKindRule,
  RelayScope, SocialPolicy,
} from "./policy/types.js";
import { knownConditions } from "./policy/types.js";
import { isJsonValue, isRecord } from "./policy/json.js";
import { cloneBounds, clonePolicy } from "./policy/clone.js";
import { addTrace } from "./policy/trace.js";
import { createSocialPolicyBodyCodec, createSocialPolicyBodySpec } from "./policy/body.js";
import { authorizationPolicyParts } from "./rules.js";
import {
  actionRank, appNamespaceRule, boundKindRule, effectiveNamespaceRule,
  intersectPolicyBounds, pairKey,
} from "./policy/intersect.js";
import {
  defaultMissingTrustedBounds, normalizeBounds, normalizePolicy, policyTopLevelFields,
} from "./policy/defaults.js";
export { defaultPolicyBounds, defaultSocialPolicy } from "./policy/defaults.js";
export type { SocialPolicyBody } from "./policy/body.js";
export type {
  AbuseLimits, AcceptConditionKind, AcceptSettings, BlockedHandling, EffectiveSocialPolicy,
  GroupIdBounds, JsonValue, KindBounds, KnockSettings, NamespaceBounds, PolicyBounds,
  PolicyResult, PolicyTrace, PolicyTraceEntry, PolicyValidationError, RelayKindOverride,
  RelayKindRule, RelayNamespaceRule, RelayScope, RelayScopeBounds, RelaySettings, RequestMode,
  ShareAudience, SocialPolicy, TombstonePolicy,
} from "./policy/types.js";

const requestModes = ["everyone", "nobody"] as const;
const shareAudiences = ["friends", "groups", "everyone", "nobody"] as const;
const relayRules = ["pass_through", "drop"] as const;
const actions = ["accept", "pending", "reject", "ignore"] as const;
const MAX_U32 = 0xffff_ffff;

function isNonnegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return isNonnegativeSafeInteger(value) && value > 0;
}

function isOneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === "string" && values.includes(value as T);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function invalid(field: string, message: string): PolicyValidationError {
  return { code: "invalid_field", field, message };
}

function validateJsonBag(value: unknown, field: string): PolicyValidationError | undefined {
  if (!isRecord(value) || !isJsonValue(value)) return invalid(field, "must be a JSON object");
  let size: ReturnType<typeof measureJson>;
  try {
    size = measureJson(value);
  } catch {
    return invalid(field, "could not measure JSON extension data");
  }
  if (size.bytes > EXTRA_MAX_BYTES) {
    return invalid(field, `exceeds the V4 ${EXTRA_MAX_BYTES}-byte limit`);
  }
  if (size.depth > EXTRA_MAX_DEPTH) {
    return invalid(field, `exceeds the V4 depth limit of ${EXTRA_MAX_DEPTH}`);
  }
  return undefined;
}

function validateCondition(condition: unknown, field: string):
  | { valid: true; kind: KnownCondition }
  | { valid: false; error: PolicyValidationError } {
  if (!isRecord(condition) || typeof condition.type !== "string") {
    return { valid: false, error: invalid(field, "must be a known accept condition") };
  }
  if (!isOneOf(condition.type, knownConditions)) {
    return {
      valid: false,
      error: {
        code: "unknown_authorization_condition",
        field,
        condition: condition.type,
      },
    };
  }
  const exact = (keys: readonly string[]) =>
    Object.keys(condition).length === keys.length && keys.every((key) => Object.hasOwn(condition, key));
  let valid = false;
  switch (condition.type) {
    case "is_friend":
    case "has_outbound_request":
    case "known_identity":
    case "valid_invite_code":
      valid = exact(["type"]);
      break;
    case "friend_status_is":
      valid = exact(["type", "status"]) &&
        isOneOf(condition.status, ["pending", "accepted", "allowed", "blocked"]);
      break;
    case "vouched_by":
      valid = exact(["type", "source"]) &&
        typeof condition.source === "string" && condition.source.length > 0;
      break;
    case "has_access_elsewhere":
      valid = exact(["type", "service", "minRole"]) &&
        typeof condition.service === "string" && condition.service.length > 0 &&
        isOneOf(condition.minRole, ["viewer", "member", "admin", "root"]);
      break;
    case "relayed_by":
      valid = exact(["type", "kind"]) &&
        isOneOf(condition.kind, ["hub", "friend"]);
      break;
  }
  return valid
    ? { valid: true, kind: condition.type }
    : { valid: false, error: invalid(field, "has invalid parameters") };
}

function validateUniqueStrings(
  value: unknown,
  field: string,
  allowed: readonly string[],
  allowEmpty = false,
): PolicyValidationError | undefined {
  if (!Array.isArray(value)) return invalid(field, "must be an array");
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isOneOf(entry, allowed)) return invalid(field, "contains an unsupported value");
    if (!allowEmpty && seen.has(entry)) return invalid(field, "must not contain duplicates");
    seen.add(entry);
  }
  return undefined;
}

function validateKindOverrides(value: unknown, field: string): PolicyValidationError | undefined {
  if (!Array.isArray(value)) return invalid(field, "must be an array");
  const seen = new Set<string>();
  for (let index = 0; index < value.length; index++) {
    const item = value[index];
    if (!isRecord(item) ||
        Object.keys(item).length !== 3 ||
        !Object.hasOwn(item, "namespace") ||
        !Object.hasOwn(item, "kind") ||
        !Object.hasOwn(item, "rule") ||
        !(item.namespace === null ||
          (typeof item.namespace === "string" && item.namespace.length > 0)) ||
        typeof item.kind !== "string" ||
        item.kind.length === 0 ||
        !isOneOf(item.rule, relayRules)) {
      return invalid(`${field}[${index}]`, "must have a nonempty kind and valid namespace/rule");
    }
    const key = pairKey(item.namespace as string | null, item.kind);
    if (seen.has(key)) return invalid(`${field}[${index}]`, "duplicates a namespace/kind pair");
    seen.add(key);
  }
  return undefined;
}

function validateNamespaceRules(value: unknown, field: string): PolicyValidationError | undefined {
  if (!isRecord(value) ||
      !hasOnlyKeys(value, ["defaultRule", "overrides"]) ||
      !isOneOf(value.defaultRule, relayRules) ||
      !isRecord(value.overrides)) return invalid(field, "must contain a default rule and overrides");
  for (const [namespace, rule] of Object.entries(value.overrides)) {
    if (namespace.length === 0 || !isOneOf(rule, relayRules)) {
      return invalid(`${field}.overrides.${namespace}`, "has an invalid namespace or rule");
    }
  }
  return undefined;
}

function validateProfileRules(value: unknown, field: string): PolicyValidationError | undefined {
  if (!isRecord(value) ||
      !hasOnlyKeys(value, ["displayNameMaxChars", "bioMaxChars", "bioMaxLines", "avatarMaxBytes"])) {
    return invalid(field, "must contain valid profile limits");
  }
  try {
    ProfileRules.fromLimits(value as unknown as SocialPolicy["profileRules"]);
  } catch {
    return invalid(field, "must not exceed shared profile limits");
  }
  return undefined;
}

function validatePolicy(value: unknown): PolicyValidationError | undefined {
  const normalized = normalizePolicy(value);
  if (!isRecord(normalized)) return invalid("policy", "must be an object");
  if (normalized.v !== 1) {
    if (typeof normalized.v === "number" && normalized.v > 1) {
      return { code: "unsupported_version", version: normalized.v };
    }
    return invalid("v", "must be version 1");
  }
  if (typeof normalized.id !== "string" || normalized.id.length === 0) {
    return invalid("id", "must be a nonempty string");
  }
  for (const field of ["rev", "updated_at"] as const) {
    if (!isNonnegativeSafeInteger(normalized[field])) {
      return invalid(field, "must be a nonnegative safe integer");
    }
  }
  if (normalized.deleted_at !== null && !isNonnegativeSafeInteger(normalized.deleted_at)) {
    return invalid("deleted_at", "must be null or a nonnegative safe integer");
  }
  for (const field of ["ext", "extra"] as const) {
    const error = validateJsonBag(normalized[field], field);
    if (error) return error;
  }
  const unknownFields: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(normalized)) {
    if (!policyTopLevelFields.has(key)) {
      Object.defineProperty(unknownFields, key, {
        value: item,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
  }
  const unknownFieldsError = validateJsonBag(unknownFields, "unknown_fields");
  if (unknownFieldsError) return unknownFieldsError;
  if (!isOneOf(normalized.requestMode, requestModes)) {
    return invalid("requestMode", "must be everyone or nobody");
  }
  if (!authorizationPolicyParts(normalized.apps)) {
    return invalid("apps", "must contain valid app authorization settings");
  }
  const profileRulesError = validateProfileRules(normalized.profileRules, "profileRules");
  if (profileRulesError) return profileRulesError;

  if (!isRecord(normalized.accept) ||
      !hasOnlyKeys(normalized.accept, ["rules", "digestsFrom", "relayedRequests", "gossipInvites", "sharesFrom"])) {
    return invalid("accept", "must contain only known fields");
  }
  const accept = normalized.accept;
  if (!Array.isArray(accept.rules)) return invalid("accept.rules", "must be an array");
  if (accept.rules.length > MAX_ACCEPT_RULES) {
    return invalid("accept.rules", `must contain at most ${MAX_ACCEPT_RULES} rules`);
  }
  for (let index = 0; index < accept.rules.length; index++) {
    const rule = accept.rules[index];
    if (!isRecord(rule) ||
        Object.keys(rule).length !== 2 ||
        !Object.hasOwn(rule, "when") ||
        !Object.hasOwn(rule, "then") ||
        !isOneOf(rule.then, actions)) {
      return invalid(`accept.rules[${index}]`, "must contain a known condition and action");
    }
    const condition = validateCondition(rule.when, `accept.rules[${index}].when`);
    if (!condition.valid) return condition.error;
  }
  if (accept.digestsFrom !== "friends") {
    return invalid("accept.digestsFrom", "must be friends");
  }
  if (!isOneOf(accept.relayedRequests, ["same_as_direct", "drop"])) {
    return invalid("accept.relayedRequests", "has an unsupported value");
  }
  if (!isOneOf(accept.gossipInvites, ["same_as_direct", "drop"])) {
    return invalid("accept.gossipInvites", "has an unsupported value");
  }
  if (!isOneOf(accept.sharesFrom, shareAudiences)) {
    return invalid("accept.sharesFrom", "has an unsupported value");
  }

  if (!isRecord(normalized.profile) || !hasOnlyKeys(normalized.profile, ["disclosure"]) ||
      !Array.isArray(normalized.profile.disclosure)) {
    return invalid("profile.disclosure", "must be an array");
  }
  for (let index = 0; index < normalized.profile.disclosure.length; index++) {
    const rule = normalized.profile.disclosure[index];
    if (!isRecord(rule) ||
        Object.keys(rule).length !== 2 ||
        !Object.hasOwn(rule, "audience") ||
        !Object.hasOwn(rule, "fields") ||
        !ProfileAudienceSchema.safeParse(rule.audience).success ||
        !Array.isArray(rule.fields)) {
      return invalid(`profile.disclosure[${index}]`, "has an invalid audience or fields");
    }
    for (const field of rule.fields) {
      if (!ProfileFieldSchema.safeParse(field).success) {
        return invalid(`profile.disclosure[${index}].fields`, "contains an unknown field");
      }
    }
  }

  if (!isRecord(normalized.relay) ||
      !hasOnlyKeys(normalized.relay, ["scope", "carries", "ttlDays", "outcomeRetentionDays",
        "kinds", "namespaces", "maxItemBytes", "maxBatchBytes"])) {
    return invalid("relay", "must contain only known fields");
  }
  const relay = normalized.relay;
  const scope = relay.scope;
  if (scope !== "friends") {
    if (!isRecord(scope) || !Array.isArray(scope.groups)) {
      return invalid("relay.scope", "must be friends or a group scope");
    }
    if (Object.keys(scope).length !== 1 || scope.groups.length === 0 ||
        new Set(scope.groups).size !== scope.groups.length ||
        scope.groups.some((group) => typeof group !== "string" || group.length === 0)) {
      return invalid("relay.scope.groups", "must contain nonempty group ids");
    }
  }
  if (!Array.isArray(relay.carries)) return invalid("relay.carries", "must be an array");
  for (const field of relay.carries) {
    if (!ProfileFieldSchema.safeParse(field).success) {
      return invalid("relay.carries", "contains an unknown profile field");
    }
  }
  if (new Set(relay.carries).size !== relay.carries.length) {
    return invalid("relay.carries", "fields must be unique");
  }
  if (!isPositiveSafeInteger(relay.ttlDays) || relay.ttlDays > 60) {
    return invalid("relay.ttlDays", "must be an integer from 1 through 60");
  }
  if (!isPositiveSafeInteger(relay.outcomeRetentionDays) ||
      relay.outcomeRetentionDays > 60) {
    return invalid("relay.outcomeRetentionDays", "must be an integer from 1 through 60");
  }
  const kindError = validateKindOverrides(relay.kinds, "relay.kinds");
  if (kindError) return kindError;
  const namespaceError = validateNamespaceRules(relay.namespaces, "relay.namespaces");
  if (namespaceError) return namespaceError;
  if (!isPositiveSafeInteger(relay.maxItemBytes) || relay.maxItemBytes > 65_536) {
    return invalid("relay.maxItemBytes", "must be an integer from 1 through 65536");
  }
  if (!isPositiveSafeInteger(relay.maxBatchBytes) || relay.maxBatchBytes > 262_144) {
    return invalid("relay.maxBatchBytes", "must be an integer from 1 through 262144");
  }

  if (!isRecord(normalized.limits) ||
      !hasOnlyKeys(normalized.limits, ["maxPendingPerPeer", "requestsPerPeerPerHour"]) ||
      normalized.limits.maxPendingPerPeer !== 1) {
    return invalid("limits.maxPendingPerPeer", "must be the fixed value 1");
  }
  if (!isPositiveSafeInteger(normalized.limits.requestsPerPeerPerHour) ||
      normalized.limits.requestsPerPeerPerHour > 5) {
    return invalid("limits.requestsPerPeerPerHour", "must be an integer from 1 through 5");
  }
  if (!isRecord(normalized.blocked) || !hasOnlyKeys(normalized.blocked, ["mode"]) ||
      normalized.blocked.mode !== "drop_and_withdraw") {
    return invalid("blocked.mode", "must be drop_and_withdraw");
  }
  if (!isRecord(normalized.tombstones) || !hasOnlyKeys(normalized.tombstones, ["retainDays"])) {
    return invalid("tombstones", "must contain only known fields");
  }
  const retainDays = normalized.tombstones.retainDays;
  if (retainDays !== null &&
      (!isPositiveSafeInteger(retainDays) || retainDays > MAX_U32)) {
    return invalid("tombstones.retainDays", "must be null or a positive u32");
  }
  if (!isRecord(normalized.knock) ||
      !hasOnlyKeys(normalized.knock, ["acceptFrom", "retryAfterHours", "expireAfterHours"])) {
    return invalid("knock", "must contain only known fields");
  }
  if (!isOneOf(normalized.knock.acceptFrom, ["anyone", "friends"])) {
    return invalid("knock.acceptFrom", "must be anyone or friends");
  }
  if (!isPositiveSafeInteger(normalized.knock.retryAfterHours) ||
      normalized.knock.retryAfterHours > 720) {
    return invalid("knock.retryAfterHours", "must be an integer from 1 through 720");
  }
  if (normalized.knock.expireAfterHours !== null) {
    return invalid("knock.expireAfterHours", "must be null in v1");
  }

  return validateBounds(normalizeBounds(normalized.appBounds), "appBounds");
}

function validateBounds(value: unknown, prefix: string): PolicyValidationError | undefined {
  if (!isRecord(value)) return invalid(prefix, "must be an object");
  if (!hasOnlyKeys(value, ["allowedRequestModes", "allowedRelayedRequests", "allowedGossipInvites",
    "allowedShareAudiences", "acceptMinimumAction", "allowedAcceptConditions", "allowedProfileFields", "profileRules",
    "relayScope", "allowedNamespaces", "allowedKinds", "maxItemBytes", "maxBatchBytes", "maxTtlDays",
    "maxOutcomeRetentionDays", "maxRequestsPerPeerPerHour", "minTombstoneRetainDays",
    "allowedKnockAcceptFrom", "maxKnockRetryAfterHours"])) {
    return invalid(prefix, "must contain only known fields");
  }
  const profileRulesError = validateProfileRules(value.profileRules, `${prefix}.profileRules`);
  if (profileRulesError) return profileRulesError;
  const enumChecks: Array<[string, readonly string[]]> = [
    ["allowedRequestModes", requestModes],
    ["allowedRelayedRequests", ["same_as_direct", "drop"]],
    ["allowedGossipInvites", ["same_as_direct", "drop"]],
    ["allowedShareAudiences", shareAudiences],
    ["allowedKnockAcceptFrom", ["anyone", "friends"]],
  ];
  for (const [field, values] of enumChecks) {
    const error = validateUniqueStrings(value[field], `${prefix}.${field}`, values);
    if (error) return error;
  }
  if (!Array.isArray(value.allowedProfileFields) ||
      value.allowedProfileFields.some((field) => !ProfileFieldSchema.safeParse(field).success) ||
      new Set(value.allowedProfileFields).size !== value.allowedProfileFields.length) {
    return invalid(`${prefix}.allowedProfileFields`, "must contain unique known profile fields");
  }
  if (!Array.isArray(value.allowedAcceptConditions)) {
    return invalid(`${prefix}.allowedAcceptConditions`, "must be an array");
  }
  const seenConditions = new Set<string>();
  for (const condition of value.allowedAcceptConditions) {
    const raw = typeof condition === "string"
      ? condition
      : isRecord(condition) && condition.kind === "unknown" &&
          typeof condition.raw === "string"
        ? condition.raw
        : undefined;
    if (raw === undefined) {
      return invalid(
        `${prefix}.allowedAcceptConditions`,
        "must contain known accept-condition kinds",
      );
    }
    if (!isOneOf(raw, knownConditions)) {
      return {
        code: "unknown_authorization_condition",
        field: `${prefix}.allowedAcceptConditions`,
        condition: raw,
      };
    }
    if (seenConditions.has(raw)) {
      return invalid(
        `${prefix}.allowedAcceptConditions`,
        "must not contain duplicates",
      );
    }
    seenConditions.add(raw);
  }
  if (!isOneOf(value.acceptMinimumAction, actions)) {
    return invalid(`${prefix}.acceptMinimumAction`, "has an unsupported action");
  }
  if (!isRecord(value.relayScope) || !hasOnlyKeys(value.relayScope, ["friends", "groups"]) ||
      typeof value.relayScope.friends !== "boolean" ||
      !isRecord(value.relayScope.groups)) {
    return invalid(`${prefix}.relayScope`, "must contain friends and group bounds");
  }
  if (value.relayScope.groups.mode === "any") {
    if (Object.keys(value.relayScope.groups).length !== 1) {
      return invalid(`${prefix}.relayScope.groups`, "has unknown fields");
    }
  } else if (value.relayScope.groups.mode === "only") {
    const ids = value.relayScope.groups.ids;
    if (!Array.isArray(ids) ||
        ids.some((id) => typeof id !== "string" || id.length === 0) ||
        new Set(ids).size !== ids.length) {
      return invalid(`${prefix}.relayScope.groups.ids`, "must contain unique nonempty ids");
    }
  } else {
    return invalid(`${prefix}.relayScope.groups.mode`, "must be any or only");
  }
  const namespaceError = validateNamespaceRules(value.allowedNamespaces, `${prefix}.allowedNamespaces`);
  if (namespaceError) return namespaceError;
  if (!isRecord(value.allowedKinds) || !hasOnlyKeys(value.allowedKinds, ["defaultRule", "overrides"]) ||
      !isOneOf(value.allowedKinds.defaultRule, relayRules)) {
    return invalid(`${prefix}.allowedKinds`, "must contain a default rule and overrides");
  }
  const kindError = validateKindOverrides(
    value.allowedKinds.overrides,
    `${prefix}.allowedKinds.overrides`,
  );
  if (kindError) return kindError;

  const numericBounds: Array<[string, number]> = [
    ["maxItemBytes", 65_536],
    ["maxBatchBytes", 262_144],
    ["maxTtlDays", 60],
    ["maxOutcomeRetentionDays", 60],
    ["maxRequestsPerPeerPerHour", 5],
    ["maxKnockRetryAfterHours", 720],
  ];
  for (const [field, maximum] of numericBounds) {
    if (!isPositiveSafeInteger(value[field]) ||
        (value[field] as number) > maximum) {
      return invalid(`${prefix}.${field}`, `must be a nonnegative integer no greater than ${maximum}`);
    }
  }
  const minTombstoneRetainDays = value.minTombstoneRetainDays;
  if (minTombstoneRetainDays !== null &&
      (!isPositiveSafeInteger(minTombstoneRetainDays) ||
        minTombstoneRetainDays > MAX_U32)) {
    return invalid(`${prefix}.minTombstoneRetainDays`, "must be null or a nonnegative u32");
  }
  return undefined;
}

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

function normalizedPolicy(value: unknown): SocialPolicy {
  return normalizePolicy(value) as SocialPolicy;
}

function policyDefaultWhenMissing(value: unknown): SocialPolicy {
  const normalized = normalizedPolicy(value);
  return normalized;
}

function toProfilePolicy(policy: ProfilePolicy): ProfilePolicy {
  return {
    disclosure: policy.disclosure.map((rule) => ({
      audience: rule.audience,
      fields: [...rule.fields],
    })),
  };
}

function userNamespaceRule(policy: SocialPolicy, namespace: string): RelayKindRule {
  return Object.hasOwn(policy.relay.namespaces.overrides, namespace)
    ? policy.relay.namespaces.overrides[namespace]
    : policy.relay.namespaces.defaultRule;
}

function userKindRule(policy: SocialPolicy, namespace: string | null, kind: string):
  RelayKindRule | undefined {
  return policy.relay.kinds.find((item) =>
    item.namespace === namespace && item.kind === kind
  )?.rule;
}

function appKindBoundPath(bounds: PolicyBounds, namespace: string | null, kind: string): string {
  const index = bounds.allowedKinds.overrides.findIndex((item) =>
    item.namespace === namespace && item.kind === kind
  );
  return index >= 0
    ? `app_bounds.allowed_kinds.overrides[${index}].rule`
    : "app_bounds.allowed_kinds.default_rule";
}

function appNamespaceBoundPath(bounds: PolicyBounds, namespace: string): string {
  return Object.hasOwn(bounds.allowedNamespaces.overrides, namespace)
    ? `app_bounds.allowed_namespaces.overrides.${namespace}`
    : "app_bounds.allowed_namespaces.default_rule";
}

function validateForEffective(user: unknown, bounds: unknown):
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

export { MAX_ACCEPT_RULES };
export type { AcceptAction, AcceptCondition, AcceptRule };
