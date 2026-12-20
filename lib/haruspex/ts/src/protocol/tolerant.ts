import {
  WireKnockStatusSchema,
  WireRoleSchema,
  isRequestType,
  type KindEntry,
} from "./messages.js";
import { isRequestWithRegistry } from "./registry.js";
import type { CoreMessageType } from "./versions.js";

export { isRequestType };

export type UnsupportedReason = "unknown-type" | "version" | "authorizing-value";

export interface UnsupportedMessage {
  messageType: string;
  reason: UnsupportedReason;
  v?: number;
  field?: string;
}

export function describeUnsupported(unsupported: UnsupportedMessage): string {
  switch (unsupported.reason) {
    case "unknown-type":
      return `unknown friendz message type "${unsupported.messageType}"`;
    case "version":
      return `unsupported version ${unsupported.v} of friendz message type "${unsupported.messageType}"`;
    case "authorizing-value":
      return `unsupported value in "${unsupported.field}" of friendz message type "${unsupported.messageType}"`;
  }
}

export class UnsupportedMessageError extends Error {
  readonly unsupported: UnsupportedMessage;

  constructor(unsupported: UnsupportedMessage) {
    super(describeUnsupported(unsupported));
    this.name = "UnsupportedMessageError";
    this.unsupported = unsupported;
  }
}

export function buildUnsupportedReply<M extends { type: string } = never>(
  unsupported: UnsupportedMessage,
  additional: readonly KindEntry<M>[] = [],
): { type: "error"; v: 1; code: "unsupported"; message: string } | null {
  if (!isRequestWithRegistry(unsupported.messageType, additional)) return null;
  return {
    type: "error",
    v: 1,
    code: "unsupported",
    message: describeUnsupported(unsupported),
  };
}

const roleValues: readonly string[] = WireRoleSchema.options;
const statusValues: readonly string[] = WireKnockStatusSchema.options;
const scopeKindValues = ["account", "browse", "resource"] as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function unknownString(value: unknown, allowed: readonly string[]): boolean {
  return typeof value === "string" && !allowed.includes(value);
}

export function findUnknownAuthorizingValue(
  messageType: CoreMessageType,
  obj: Record<string, unknown>,
): string | null {
  if (messageType === "knock-outcome") {
    if (unknownString(obj["status"], statusValues)) return "status";
    if (unknownString(obj["grantedRole"], roleValues)) return "grantedRole";
  }
  if (messageType === "acl-change" && unknownString(obj["newRole"], roleValues)) {
    return "newRole";
  }
  if (messageType === "knock-request") {
    const scope = obj["scope"];
    if (!isPlainObject(scope)) return null;
    if (unknownString(scope["kind"], scopeKindValues)) return "scope.kind";
    if (
      scope["kind"] === "resource" &&
      unknownString(scope["requestedRole"], roleValues)
    ) {
      return "scope.requestedRole";
    }
  }
  return null;
}

function digestEntryHasUnknownAuthorizingValue(entry: unknown): boolean {
  if (!isPlainObject(entry)) return false;
  const scope = entry["scope"];
  if (!isPlainObject(scope)) return false;
  if (unknownString(scope["kind"], scopeKindValues)) return true;
  return (
    scope["kind"] === "resource" &&
    unknownString(scope["requestedRole"], roleValues)
  );
}

export function dropUnsupportedDigestEntries(
  obj: Record<string, unknown>,
): { obj: Record<string, unknown>; dropped: number } {
  let dropped = 0;
  let next = { ...obj };

  const pendingKnocks = obj["pendingKnocks"];
  if (Array.isArray(pendingKnocks)) {
    const kept = pendingKnocks.filter((entry) => !digestEntryHasUnknownAuthorizingValue(entry));
    dropped += pendingKnocks.length - kept.length;
    next = { ...next, pendingKnocks: kept };
  }

  const friendRequestOutcomes = obj["friendRequestOutcomes"];
  if (Array.isArray(friendRequestOutcomes)) {
    const kept = friendRequestOutcomes.filter((entry) => {
      if (!isPlainObject(entry)) return true;
      const outcome = entry["outcome"];
      return typeof outcome !== "string" || outcome === "accepted" || outcome === "rejected";
    });
    dropped += friendRequestOutcomes.length - kept.length;
    next = { ...next, friendRequestOutcomes: kept };
  }

  return { obj: next, dropped };
}
