import { EXTRA_MAX_DEPTH } from "../../record/extra.js";
import type { JsonValue } from "./types.js";

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function isJsonValue(value: unknown, seen = new Set<object>(), depth = 0): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value !== "object") return false;
  if (depth > EXTRA_MAX_DEPTH) return false;
  if (seen.has(value)) return false;
  seen.add(value);
  let valid: boolean;
  if (Array.isArray(value)) {
    valid = Array.from(value).every((item) => isJsonValue(item, seen, depth + 1));
  } else if (isRecord(value)) {
    valid = Object.values(value).every((item) => isJsonValue(item, seen, depth + 1));
  } else {
    valid = false;
  }
  seen.delete(value);
  return valid;
}

export function cloneJson<T extends JsonValue>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item) => cloneJson(item)) as T;
  return cloneJsonObject(value) as T;
}

function cloneJsonObject(value: Record<string, unknown>): Record<string, JsonValue> {
  const result: Record<string, JsonValue> = {};
  for (const [key, item] of Object.entries(value)) {
    if (!isJsonValue(item)) throw new TypeError("value is not valid JSON");
    Object.defineProperty(result, key, {
      value: cloneJson(item),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return result;
}

export function cloneUnknownBag(value: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  if (!isRecord(value) || !isJsonValue(value)) {
    throw new TypeError("validated policy extension data became invalid");
  }
  return cloneJsonObject(value);
}
