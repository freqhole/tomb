// user policy section: validates a stored or supplied social policy document.

import { MAX_ACCEPT_RULES } from "../../request/accept.js";
import { ProfileAudienceSchema, ProfileFieldSchema } from "../../profile/profile.js";
import { authorizationPolicyParts } from "../../access/rules.js";
import type { PolicyValidationError } from "../types.js";
import { isRecord } from "../json.js";
import { normalizeBounds, normalizePolicy, policyTopLevelFields } from "../defaults.js";
import {
  MAX_U32, actions, hasOnlyKeys, invalid, isNonnegativeSafeInteger, isOneOf, isPositiveSafeInteger,
  requestModes, shareAudiences, validateCondition, validateJsonBag, validateKindOverrides,
  validateNamespaceRules, validateProfileRules,
} from "./fields.js";
import { validateBounds } from "./bounds.js";

export function validatePolicy(value: unknown): PolicyValidationError | undefined {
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
