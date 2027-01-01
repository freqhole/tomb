// app bounds section: validates the app-owned bounds embedded in or supplied with a policy.

import { ProfileFieldSchema } from "../../profile/profile.js";
import type { PolicyValidationError } from "../types.js";
import { knownConditions } from "../types.js";
import { isRecord } from "../json.js";
import {
  MAX_U32, actions, hasOnlyKeys, invalid, isOneOf, isPositiveSafeInteger, relayRules, requestModes,
  shareAudiences, validateKindOverrides, validateNamespaceRules, validateProfileRules,
  validateUniqueStrings,
} from "./fields.js";

export function validateBounds(value: unknown, prefix: string): PolicyValidationError | undefined {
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
