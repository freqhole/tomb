// remove when the frozen flat gossip format is retired.
import { z } from "zod";

import {
  GossipDigestFriendRequestOutcomeSchema,
  GossipDigestPendingFriendRequestSchema,
} from "../../../../protocol/index.js";
import { EnvelopeSchema } from "../../../../record/codegen/schema.js";
import { measureJson, type RecordLimits } from "../../../../record/extra.js";
import type { PeerKey } from "../../../../identity/index.js";

/** gossip has no record identity or peer keys; the caller supplies both and a timestamp parser. */
export interface GossipReadContext {
  envelope: z.input<typeof EnvelopeSchema>;
  requestId: string;
  resolvePeer(nodeId: string): string;
  parseTimestamp(value: string): number;
}

export interface GossipWriteContext {
  nodeId(key: PeerKey): string;
  formatTimestamp(value: number): string;
}

type GossipKind = "relayed" | "outcome";
const fields = {
  relayed: {
    schema: GossipDigestPendingFriendRequestSchema,
    parties: ["from", "to"],
    time: "requested",
  },
  outcome: {
    schema: GossipDigestFriendRequestOutcomeSchema,
    parties: ["from", "resolver"],
    time: "resolved",
  },
} as const;
const partyFields = {
  Username: "username",
  Bio: "bio",
  AvatarDataUrl: "avatar_data_url",
  AccentColor: "accent_color",
} as const;
const legacyBag = "haruspex.legacy_gossip";

export function gossipToRecord(
  kind: GossipKind,
  input: unknown,
  context: GossipReadContext,
  limits: RecordLimits,
): Record<string, unknown> {
  const config = fields[kind];
  const wire = config.schema.parse(input) as Record<string, unknown>;
  if (!isObject(input)) throw new Error("gossip entry must be an object");
  const consumed = new Set([`${config.time}At`, "expiresAt", ...(kind === "outcome" ? ["outcome"] : [])]);
  for (const party of config.parties) {
    consumed.add(`${party}NodeId`);
    if (kind === "relayed" || party === "resolver") {
      for (const suffix of Object.keys(partyFields)) consumed.add(`${party}${suffix}`);
    }
  }
  const unknown = Object.fromEntries(
    Object.entries(input).filter(([key]) =>
      !consumed.has(key) || !Object.hasOwn(config.schema.shape, key)),
  );
  const extra = Object.keys(unknown).length
    ? { [legacyBag]: { v: 1, fields: unknown } }
    : {};
  const size = measureJson(extra);
  if (size.bytes > limits.maxBytes || size.depth > limits.maxDepth) {
    throw new Error("gossip legacy fields exceed record limits");
  }
  const record: Record<string, unknown> = {
    ...EnvelopeSchema.parse(context.envelope),
    request_id: context.requestId,
    [`${config.time}_at`]: context.parseTimestamp(wire[`${config.time}At`] as string),
    expires_at: context.parseTimestamp(wire.expiresAt as string),
    ext: {},
    extra,
  };
  if (kind === "outcome") record.outcome = wire.outcome;
  for (const party of config.parties) {
    record[`${party}_node_id`] = context.resolvePeer(wire[`${party}NodeId`] as string);
    if (kind === "outcome" && party === "from") continue;
    for (const [wireSuffix, recordSuffix] of Object.entries(partyFields)) {
      const key = `${party}${wireSuffix}`;
      if (Object.hasOwn(wire, key)) record[`${party}_${recordSuffix}`] = wire[key];
    }
  }
  return record;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function partyToGossip(
  target: Record<string, unknown>,
  party: string,
  value: unknown,
  context: GossipWriteContext,
  allowCard: boolean,
): void {
  if (!isObject(value) || typeof value.key !== "string") throw new Error("invalid party");
  target[`${party}NodeId`] = context.nodeId(value.key as PeerKey);
  if (!allowCard && value.card != null) throw new Error("gossip cannot carry this profile card");
  if (!isObject(value.card)) {
    if (party === "from" && allowCard) target.fromUsername = "";
    return;
  }
  const card = value.card;
  let carried = false;
  if (typeof card.display_name === "string") {
    target[`${party}Username`] = card.display_name;
    carried = true;
  } else if (party === "from") target.fromUsername = "";
  if (typeof card.bio === "string") {
    target[`${party}Bio`] = card.bio;
    carried = true;
  }
  if (isObject(card.avatar) && typeof card.avatar.value === "string") {
    target[`${party}AvatarDataUrl`] = card.avatar.kind === "blake3"
      ? `blake3:${card.avatar.value}` : card.avatar.value;
    carried = true;
  }
  if (!isObject(card.ext)) throw new Error("invalid profile extension bag");
  for (const [name, raw] of Object.entries(card.ext)) {
    if (name !== "presentation" || !isObject(raw) || raw.v !== 1 ||
        Object.keys(raw).some(key => key !== "v" && key !== "accent")) {
      throw new Error("gossip cannot carry profile extensions");
    }
    if (raw.accent == null) throw new Error("gossip cannot carry empty presentation data");
    target[`${party}AccentColor`] = raw.accent;
    carried = true;
  }
  if (!carried) throw new Error("gossip cannot carry an empty profile card");
}

export function recordToGossip(
  kind: GossipKind,
  record: Record<string, unknown>,
  context: GossipWriteContext,
): Record<string, unknown> {
  if (record.v !== 1 || !isObject(record.ext) || Object.keys(record.ext).length ||
      !isObject(record.extra) ||
      (kind === "relayed" &&
        (record.message != null || record.via != null || record.vouched_by != null))) {
    throw new Error("gossip cannot carry this record data");
  }
  const config = fields[kind];
  const extra = record.extra;
  const names = Object.keys(extra);
  if (names.some(name => name !== legacyBag)) throw new Error("gossip cannot carry record extras");
  let unknown: Record<string, unknown> = {};
  if (Object.hasOwn(extra, legacyBag)) {
    const bag = extra[legacyBag];
    if (!isObject(bag) || bag.v !== 1 || !isObject(bag.fields) ||
        Object.keys(bag).some(key => key !== "v" && key !== "fields") ||
        !Object.keys(bag.fields).length) {
      throw new Error("invalid gossip legacy bag");
    }
    unknown = bag.fields;
  }
  const wire: Record<string, unknown> = {
    [`${config.time}At`]: context.formatTimestamp(record[`${config.time}_at`] as number),
    expiresAt: context.formatTimestamp(record.expires_at as number),
  };
  if (kind === "outcome") wire.outcome = record.outcome;
  for (const party of config.parties) {
    partyToGossip(wire, party, record[party], context, kind === "relayed" || party === "resolver");
  }
  const output = config.schema.parse(wire) as Record<string, unknown>;
  for (const [key, value] of Object.entries(unknown)) {
    if (Object.hasOwn(config.schema.shape, key)) throw new Error("gossip legacy field conflicts with wire");
    Object.defineProperty(output, key, {
      value, enumerable: true, configurable: true, writable: true,
    });
  }
  return output;
}
