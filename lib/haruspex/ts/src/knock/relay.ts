import { z } from "zod";
import {
  GossipDigestPendingKnockSchema,
  type GossipDigestPendingKnock,
} from "../protocol/messages.js";
import type { KnockRecord, KnockStore } from "./types.js";

/** authorization facts derived by the caller for this entry's resource. */
export interface KnockRelayFacts {
  receivedFrom: string;
  isFriend: boolean;
  membership: { resourceId: string; role: string } | null;
}

export interface RelayedKnock {
  record: KnockRecord;
  receivedFrom: string;
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * check only relay eligibility, not the validity of the entire wire entry.
 * callers must authenticate the immediate sender and independently derive the
 * friendship and resource membership facts for each entry.
 */
export function isKnockRelayEligible(
  entry: GossipDigestPendingKnock,
  facts: KnockRelayFacts,
): boolean {
  return !!entry && !!facts &&
    facts.isFriend === true &&
    nonempty(facts.receivedFrom) &&
    nonempty(entry.nodeId) &&
    facts.receivedFrom !== entry.nodeId &&
    entry.scope?.kind === "resource" &&
    nonempty(entry.scope.resourceId) &&
    !!facts.membership &&
    nonempty(facts.membership.resourceId) &&
    facts.membership.resourceId === entry.scope.resourceId &&
    (facts.membership.role === "member" || facts.membership.role === "admin");
}

// uuid::Uuid::parse_str accepts simple, hyphenated, braced and urn forms.
const simpleUuid = "[0-9a-fA-F]{32}";
const hyphenatedUuid = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const uuidPattern = new RegExp(
  `^(?:${simpleUuid}|${hyphenatedUuid}|\\{${hyphenatedUuid}\\}|urn:uuid:${hyphenatedUuid})(?![\\s\\S])`,
  "i",
);
const timestampSchema = z.iso.datetime({ offset: true });

function canonicalUuid(value: string): string {
  if (!uuidPattern.test(value)) {
    throw new Error("invalid knock UUID");
  }
  const hex = value.replace(/^urn:uuid:/i, "").replace(/[{}-]/g, "").toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function timestampMillis(timestamp: string): number {
  // RFC3339 permits lowercase t and z; the validator uses uppercase.
  const normalized = timestamp.replace("t", "T").replace(/z$/, "Z");
  const leapMatch = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}):60(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(normalized);
  const leapSecond = leapMatch?.[0] === normalized ? leapMatch : null;
  // match Rust's time parser: represent a leap second as the preceding millisecond.
  const parseable = leapSecond ? `${leapSecond[1]}:59.999${leapSecond[2]}` : normalized;
  timestampSchema.parse(parseable);
  const millis = Date.parse(parseable);
  if (!Number.isSafeInteger(millis) || millis < 0) {
    throw new Error("invalid knock timestamp");
  }
  if (leapSecond) {
    const next = new Date(millis + 1);
    if (next.getUTCDate() !== 1 || next.getUTCHours() !== 0 ||
        next.getUTCMinutes() !== 0 || next.getUTCSeconds() !== 0) {
      throw new Error("invalid knock leap second");
    }
  }
  return millis;
}

/**
 * merge one authorized resource knock without invoking acceptance effects.
 * the caller must authenticate receivedFrom and derive the friendship and
 * membership facts for this entry; this function provides no network endpoint.
 * returns null for ineligible or already known entries and propagates errors.
 */
export async function mergeRelayedKnock(
  store: KnockStore,
  entry: GossipDigestPendingKnock,
  facts: KnockRelayFacts,
): Promise<RelayedKnock | null> {
  const input = entry as {
    username?: unknown;
    scope?: { kind?: unknown; requestedRole?: unknown; requestedUsername?: unknown } | null;
  } | null;
  if (input?.username === null) {
    throw new TypeError("invalid knock username");
  }
  if (input?.scope?.kind === "resource" && input.scope.requestedRole === null) {
    throw new TypeError("invalid requested knock role");
  }
  if (input?.scope?.kind === "account" && input.scope.requestedUsername === null) {
    throw new TypeError("invalid requested knock username");
  }
  const wire = GossipDigestPendingKnockSchema.parse(entry);
  const id = canonicalUuid(wire.knockId);
  const createdAt = timestampMillis(wire.knockedAt);
  if (!isKnockRelayEligible(wire, facts)) return null;
  const receivedFrom = facts.receivedFrom;

  const record: KnockRecord = {
    id,
    nodeId: wire.nodeId,
    direction: "inbound",
    scope: wire.scope,
    message: wire.message,
    status: "pending",
    createdAt,
    decisions: [],
    metadata: {
      ...(wire.username !== undefined ? { username: wire.username } : {}),
      relayedBy: receivedFrom,
      knockedAt: wire.knockedAt,
    },
  };
  return await store.mergeKnock(record) ? { record, receivedFrom } : null;
}
