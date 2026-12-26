// shared guards and field validators used by the user policy and app bounds checks.

import { ProfileRules } from "../../profile/profile.js";
import { EXTRA_MAX_BYTES, EXTRA_MAX_DEPTH, measureJson } from "../../../record/extra.js";
import type { KnownCondition, PolicyValidationError, SocialPolicy } from "../types.js";
import { knownConditions } from "../types.js";
import { isJsonValue, isRecord } from "../json.js";
import { pairKey } from "../intersect.js";

export const requestModes = ["everyone", "nobody"] as const;
export const shareAudiences = ["friends", "groups", "everyone", "nobody"] as const;
export const relayRules = ["pass_through", "drop"] as const;
export const actions = ["accept", "pending", "reject", "ignore"] as const;
export const MAX_U32 = 0xffff_ffff;

export function isNonnegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isPositiveSafeInteger(value: unknown): value is number {
  return isNonnegativeSafeInteger(value) && value > 0;
}

export function isOneOf<T extends string>(value: unknown, values: readonly T[]): value is T {
  return typeof value === "string" && values.includes(value as T);
}

export function hasOnlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

export function invalid(field: string, message: string): PolicyValidationError {
  return { code: "invalid_field", field, message };
}

export function validateJsonBag(value: unknown, field: string): PolicyValidationError | undefined {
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

export function validateCondition(condition: unknown, field: string):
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

export function validateUniqueStrings(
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

export function validateKindOverrides(value: unknown, field: string): PolicyValidationError | undefined {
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

export function validateNamespaceRules(value: unknown, field: string): PolicyValidationError | undefined {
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

export function validateProfileRules(value: unknown, field: string): PolicyValidationError | undefined {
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
