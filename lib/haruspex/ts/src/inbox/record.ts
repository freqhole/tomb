import { z } from "zod";
import { peerKeyCanonical as peer, peerKeyInput } from "../identity/foundation/schema.js";
import {
  DEFAULT_RECORD_LIMITS,
  measureJson,
  type RecordLimits,
} from "../record/extra.js";
import { createExtRegistry, type ExtRegistry } from "../record/ext_registry.js";
import { canonicalJson } from "../record/canonical.js";
import { EnvelopeSchema, ExtSchema, ExtraSchema } from "../record/codegen/schema.js";
import type { RecordBodySpec } from "../record/types.js";
import { RecordIdSchema, UnixMillisSchema, type RecordId, type UnixMillis } from "../social/core/primitives.js";
import { InboxItemBodySchema, InboxItemDeliverySchema } from "./codegen/schema.js";
import type { InboxItem, InboxItemBody, InboxItemDelivery } from "./model.js";

const bodySchema = InboxItemBodySchema.extend({
  from: peer,
  to: z.array(peer),
});
const deliverySchema = InboxItemDeliverySchema.extend({
  from: peerKeyInput,
  to: z.array(peerKeyInput),
  source_item_id: RecordIdSchema,
  expires_at: UnixMillisSchema,
});
const recordSchema = bodySchema.extend({
  ...EnvelopeSchema.shape,
  deleted_at: EnvelopeSchema.shape.deleted_at.unwrap(),
  ext: ExtSchema,
  extra: ExtraSchema,
});
const knownKeys = new Set(Object.keys(recordSchema.shape));

function bounded(value: unknown, limits: RecordLimits): void {
  const size = measureJson(value);
  if (size.bytes > limits.maxBytes || size.depth > limits.maxDepth) {
    throw new Error("inbox record data exceeds bounds");
  }
}

function preserveNested<T extends Record<string, unknown>>(
  parsed: T, raw: unknown, known: readonly string[], limits: RecordLimits,
): T {
  const unknown = Object.fromEntries(
    Object.entries(raw as Record<string, unknown>).filter(([key]) => !known.includes(key)),
  );
  bounded(unknown, limits);
  return { ...unknown, ...parsed };
}

function preserveBody(
  body: z.output<typeof bodySchema>, raw: Record<string, unknown>, limits: RecordLimits,
): z.output<typeof bodySchema> {
  const summary = preserveNested(body.summary, raw.summary, ["title", "subtitle", "thumbnail", "message"], limits);
  let offer = body.offer;
  if (body.offer) {
    const known = body.offer.kind === "resource" ? ["kind", "resource", "role"] : ["kind", "group"];
    offer = preserveNested(body.offer, raw.offer, known, limits);
  }
  const rawOpen = raw.open as unknown[];
  const open = body.open.map((link, index) =>
    preserveNested(link, rawOpen[index], ["target", "url"], limits),
  );
  return { ...body, summary, offer, open };
}

function bodyWire(body: Omit<InboxItemBody, "state">) {
  return {
    kind: body.kind,
    app: body.app,
    from: body.from,
    to: body.to,
    summary: {
      ...body.summary,
      title: body.summary.title,
      subtitle: body.summary.subtitle ?? null,
      thumbnail: body.summary.thumbnail ?? null,
      message: body.summary.message ?? null,
    },
    offer: body.offer ?? null,
    open: body.open,
    actions: body.actions,
    expires_at: body.expiresAt,
  };
}

function summaryFromWire(summary: z.output<typeof bodySchema>["summary"]) {
  return {
    ...summary,
    subtitle: summary.subtitle ?? undefined,
    thumbnail: summary.thumbnail ?? undefined,
    message: summary.message ?? undefined,
  };
}

export function inboxDeliveryToWire(item: InboxItemDelivery) {
  return deliverySchema.parse({
    ...bodyWire(item), source_item_id: item.sourceItemId, ext: item.ext, extra: item.extra,
  });
}

export function inboxDeliveryFromWire(input: unknown): InboxItemDelivery {
  const { source_item_id, expires_at, summary, offer, ...body } = deliverySchema.parse(input);
  return { ...body, sourceItemId: source_item_id, expiresAt: expires_at, summary: summaryFromWire(summary), offer: offer ?? undefined };
}

export const inboxItemBodySpec: RecordBodySpec<InboxItemBody> = {
  kind: "inbox_item",
  version: 1,
  validate(body) {
    const raw = { ...bodyWire(body), state: body.state };
    preserveBody(bodySchema.parse(raw), raw, DEFAULT_RECORD_LIMITS);
  },
  index(body) {
    return [["app", body.app]];
  },
};

export interface InboxRecordOptions {
  limits?: RecordLimits;
  registry?: ExtRegistry;
}

export function inboxItemFromWire(input: unknown, options: InboxRecordOptions = {}): InboxItem {
  const limits = options.limits ?? DEFAULT_RECORD_LIMITS;
  if (!Number.isSafeInteger(limits.maxBytes) || limits.maxBytes < 0 ||
      !Number.isSafeInteger(limits.maxDepth) || limits.maxDepth < 0) {
    throw new RangeError("record limits must be nonnegative safe integers");
  }
  canonicalJson(input);
  const parsed = recordSchema.parse(input);
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("inbox record must be an object");
  }
  const raw = input as Record<string, unknown>;
  const unknownFields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!knownKeys.has(key)) {
      Object.defineProperty(unknownFields, key, {
        value, enumerable: true, configurable: true, writable: true,
      });
    }
  }
  const ext = Object.fromEntries(Object.entries(raw.ext as Record<string, unknown>));
  const extra = Object.fromEntries(Object.entries(raw.extra as Record<string, unknown>));
  bounded(unknownFields, limits);
  bounded(ext, limits);
  bounded(extra, limits);
  const body = preserveBody(parsed, raw, limits);
  (options.registry ?? createExtRegistry()).validate("inbox_item", ext, limits);
  return {
    id: parsed.id as RecordId,
    rev: parsed.rev,
    updated_at: parsed.updated_at,
    deleted_at: parsed.deleted_at,
    v: parsed.v,
    ext,
    extra,
    unknownFields,
    kind: parsed.kind,
    app: parsed.app,
    from: parsed.from,
    to: parsed.to,
    summary: summaryFromWire(body.summary),
    offer: body.offer ?? undefined,
    open: body.open,
    actions: parsed.actions,
    state: parsed.state,
    expiresAt: parsed.expires_at as UnixMillis,
  };
}

export function inboxItemToWire(item: InboxItem, options: InboxRecordOptions = {}): Record<string, unknown> {
  const unknown = item.unknownFields ?? {};
  for (const key of Object.keys(unknown)) {
    if (knownKeys.has(key)) throw new Error("unknown inbox field conflicts with known field");
  }
  const wire = {
    ...unknown,
    ...bodyWire(item),
    state: item.state,
    id: item.id,
    rev: item.rev,
    updated_at: item.updated_at,
    deleted_at: item.deleted_at,
    v: item.v,
    ext: item.ext,
    extra: item.extra,
  };
  inboxItemFromWire(wire, options);
  return wire;
}
