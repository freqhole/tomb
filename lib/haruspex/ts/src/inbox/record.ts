import { z } from "zod";
import { parsePeerKey, type PeerKey } from "../identity/index.js";
import {
  DEFAULT_RECORD_LIMITS,
  measureJson,
  type RecordLimits,
} from "../record/extra.js";
import { createExtRegistry, type ExtRegistry } from "../record/ext_registry.js";
import type { RecordBodySpec } from "../record/types.js";
import type { RecordId, UnixMillis } from "../social/primitives.js";
import type { InboxItem, InboxItemBody } from "./model.js";

const peer = z.custom<PeerKey>(value => typeof value === "string" && parsePeerKey(value).ok);
const safe = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const summary = z.looseObject({
  title: z.string(),
  subtitle: z.string().nullish(),
  thumbnail: z.string().nullish(),
  message: z.string().nullish(),
});
const offer = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.literal("resource"), resource: z.string(), role: z.enum(["viewer", "member", "admin", "root"]) }),
  z.looseObject({ kind: z.literal("group"), group: z.string() }),
]);
const bodySchema = z.object({
  kind: z.string().min(1),
  app: z.string().min(1),
  from: peer,
  to: z.array(peer),
  summary,
  offer: offer.nullish(),
  open: z.array(z.looseObject({ target: z.enum(["app", "web"]), url: z.string() })),
  actions: z.array(z.enum(["accept", "decline", "dismiss", "open"])),
  state: z.enum(["new", "seen", "accepted", "declined", "dismissed"]),
  expires_at: safe,
});
const recordSchema = bodySchema.extend({
  id: z.string().min(1),
  rev: safe,
  updated_at: safe,
  deleted_at: safe.nullable(),
  v: z.number().int().min(1).max(0xffffffff),
  ext: z.record(z.string(), z.unknown()),
  extra: z.record(z.string(), z.unknown()),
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

function bodyWire(body: InboxItemBody) {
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
    state: body.state,
    expires_at: body.expiresAt,
  };
}

export const inboxItemBodySpec: RecordBodySpec<InboxItemBody> = {
  kind: "inbox_item",
  version: 1,
  validate(body) {
    const raw = bodyWire(body);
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
  const parsed = recordSchema.parse(input);
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("inbox record must be an object");
  }
  const limits = options.limits ?? DEFAULT_RECORD_LIMITS;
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
    summary: {
      ...body.summary,
      title: body.summary.title,
      subtitle: body.summary.subtitle ?? undefined,
      thumbnail: body.summary.thumbnail ?? undefined,
      message: body.summary.message ?? undefined,
    },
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
